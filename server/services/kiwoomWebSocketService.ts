/**
 * 키움증권 WebSocket 실시간 시세 서비스
 * 키움증권 WebSocket API와 통신하는 서비스 클래스
 */
import WebSocket from 'ws'

interface WebSocketConfig {
  socketUrl: string // wss://api.kiwoom.com:10000/api/dostk/websocket 또는 wss://mockapi.kiwoom.com:10000/api/dostk/websocket
  accessToken: string
}

interface RealTimeData {
  trnm: string
  data?: Array<{
    values: Record<string, string>
    type: string
    name: string
    item: string
  }>
  return_code?: number
  return_msg?: string
}

type RealTimeDataCallback = (data: RealTimeData) => void

export class KiwoomWebSocketService {
  private websocket: WebSocket | null = null
  private config: WebSocketConfig | null = null
  private connected: boolean = false
  private loggedIn: boolean = false
  private pingInterval: NodeJS.Timeout | null = null
  private reconnectAttempts: number = 0
  private reconnectDelay: number = 3000
  private dataCallbacks: Set<RealTimeDataCallback> = new Set()
  // 재연결 시 최신 토큰을 받아오기 위한 공급자 (만료된 토큰으로 재시도하면 영구 실패)
  private tokenProvider: (() => Promise<string>) | null = null
  // 등록된 실시간 항목을 기억한다. 연결이 끊겼다 돌아오면 이걸로 다시 등록해야
  // 시세가 영구히 끊기지 않는다 (서버 재시작·네트워크 단절 후 복구용).
  private registrations: Map<string, { items: Set<string>; types: Set<string> }> = new Map()

  // 미국주식 실시간: 경로(/api/us/websocket)와 item 형식이 달라 소켓을 분리한다.
  private usSocket: WebSocket | null = null
  private usLoggedIn: boolean = false
  private usToken: string | null = null
  private usReconnectAttempts: number = 0
  private usRegistrations: Map<string, { items: Map<string, string>; types: Set<string> }> = new Map()
  /**
   * R10001(동일 앱키 중복 접속)로 밀려난 상태.
   * 이때 재연결하면 상대를 다시 끊고, 상대도 재연결해 서로 끊는 무한 핑퐁이 된다.
   * 밀려난 쪽은 자동 재연결을 멈추고 사용자에게 알린다.
   */
  private displaced: boolean = false
  private displacedCallback: ((message: string) => void) | null = null
  // 실시간 수신 진단용 카운터
  private recentTickCount: number = 0

  // 사용자(계좌)별로 독립 인스턴스를 만든다. 계정이 다르면 시세 등록도 분리돼야 한다.
  constructor() {}

  /**
   * WebSocket 연결
   */
  async connect(socketUrl: string, accessToken: string, tokenProvider?: () => Promise<string>): Promise<void> {
    if (this.websocket && this.connected) {
      console.log('[WebSocket] 이미 연결되어 있습니다.')
      // 토큰 갱신 수단은 항상 최신 것으로 교체
      if (tokenProvider) this.tokenProvider = tokenProvider
      return
    }

    // 이전 소켓이 아직 CONNECTING/OPEN 인데 connected 플래그만 false인 경우
    // 새로 열면 같은 앱키로 소켓이 2개가 되어 키움이 한쪽을 R10001로 끊는다.
    if (this.websocket) {
      const state = this.websocket.readyState
      if (state === WebSocket.CONNECTING) {
        console.log('[WebSocket] 이미 연결 진행 중입니다. 중복 연결을 건너뜁니다.')
        return
      }
      // 남아 있는 소켓은 확실히 정리한 뒤 새로 연다
      this.websocket.removeAllListeners()
      try {
        this.websocket.close()
      } catch {
        // 이미 닫힌 소켓
      }
      this.websocket = null
    }

    if (tokenProvider) this.tokenProvider = tokenProvider
    this.config = { socketUrl, accessToken }
    // 사용자가 직접 연결을 요청했으므로 밀려난 상태를 해제한다
    this.displaced = false
    return new Promise((resolve, reject) => {
      try {
        console.log(`[WebSocket] 연결 시도: ${socketUrl}`)
        this.websocket = new WebSocket(socketUrl)

        // 로그인 응답 전에는 등록 요청을 보낼 수 없으므로 LOGIN 응답에서 resolve
        const settle = { done: false }
        const failLogin = (message: string) => {
          if (settle.done) return
          settle.done = true
          reject(new Error(message))
        }

        // 연결 성공
        this.websocket.on('open', () => {
          console.log('[WebSocket] 서버와 연결되었습니다.')
          this.connected = true
          // ⚠️ 여기서 reconnectAttempts를 0으로 만들면 안 된다.
          //    "접속 → 로그인 → R10001 밀려남" 반복 시 백오프가 초기화돼 무한 핑퐁이 된다.
          //    실제 데이터(REAL)가 흐를 때만 리셋한다.

          // 로그인 패킷 전송
          console.log('[WebSocket] 로그인 패킷 전송')
          this.sendMessage({ trnm: 'LOGIN', token: accessToken })

          // PING 인터벌 시작 (30초마다)
          this.startPingInterval()
        })

        // 에러 발생
        this.websocket.on('error', (error) => {
          console.error('[WebSocket] 연결 오류:', error)
          this.connected = false
          this.loggedIn = false
          settle.done ? undefined : failLogin((error as any)?.message || 'WebSocket 연결 오류')
        })

        // 연결 종료
        this.websocket.on('close', () => {
          console.log('[WebSocket] 연결이 종료되었습니다.')
          this.connected = false
          this.loggedIn = false
          this.stopPingInterval()

          // R10001로 밀려난 경우 재연결하지 않는다.
          // (재연결하면 상대를 다시 끊고 상대도 재연결해 서로 끊는 무한 반복)
          if (this.displaced) {
            console.log('[WebSocket] 중복 접속으로 종료되어 자동 재연결을 건너뜁니다.')
            return
          }

          // 그 외 단절은 자동 재연결: 횟수 제한 없이 계속 시도한다.
          // 한 번 실패로 시세가 영구히 멈추면 실시간 기능 자체가 죽는다.
          if (!this.config) return
          // 재연결 지수 백오프 (최대 30초)
          const delay = Math.min(this.reconnectDelay * Math.pow(2, this.reconnectAttempts), 30000)
          this.reconnectAttempts++
          console.log(`[WebSocket] ${Math.round(delay / 1000)}초 후 재연결 시도 (${this.reconnectAttempts}회차)`)
          setTimeout(() => {
            if (!this.loggedIn && this.config) {
              // 재연결 전에 최신 토큰을 받아온다 (만료 토큰으로는 로그인 불가)
              const reconnect = async () => {
                if (this.tokenProvider) {
                  try {
                    this.config!.accessToken = await this.tokenProvider()
                  } catch (error: any) {
                    console.error('[WebSocket] 토큰 갱신 실패:', error.message)
                  }
                }
                await this.connect(this.config!.socketUrl, this.config!.accessToken)
              }
              reconnect().catch((error) => {
                console.error('[WebSocket] 재연결 실패:', error.message)
              })
            }
          }, delay)
        })

        // 메시지 수신
        this.websocket.on('message', (data: WebSocket.Data) => {
          try {
            const response: RealTimeData = JSON.parse(data.toString())

            // PING 처리
            if (response.trnm === 'PING') {
              this.sendMessage(response) // PONG 응답
              return
            }

            // SYSTEM: 키움 서버의 강제 종료 통보 (R10001 = 동일 앱키 중복 접속)
            // 여기서 재연결하면 상대 세션을 다시 끊어 무한 핑퐁이 된다.
            if ((response as any).trnm === 'SYSTEM') {
              const code = String((response as any).code || '')
              const message = String((response as any).message || '')

              if (code === 'R10001') {
                this.displaced = true
                console.error(
                  '[WebSocket] 동일 앱키로 다른 곳에서 접속해 세션이 종료되었습니다. ' +
                  '자동 재연결을 중단합니다 (핑퐁 방지).'
                )
                this.displacedCallback?.(
                  '같은 키움 계정(앱키)으로 다른 곳에서 접속해 실시간 시세가 중단되었습니다. ' +
                  '다른 탭이나 HTS를 닫고 다시 연결해주세요.'
                )
              } else {
                console.warn(`[WebSocket] 서버 통보: [${code}] ${message}`)
              }
              return
            }

            // LOGIN 응답 처리
            if (response.trnm === 'LOGIN') {
              if (response.return_code !== 0) {
                console.error('[WebSocket] 로그인 실패:', response.return_msg)
                failLogin(response.return_msg || '로그인 실패')
                this.disconnect()
              } else {
                console.log('[WebSocket] 로그인 성공')
                this.loggedIn = true
                // ⚠️ 여기서 reconnectAttempts를 0으로 리셋하면
                //    "로그인 성공 → 즉시 R10001로 밀려남" 이 반복될 때
                //    백오프가 계속 초기화돼 3초마다 무한 핑퐁이 된다.
                //    실제로 데이터가 흐른 뒤에만 리셋한다.
                // 끊겼다 돌아왔으면 기존 등록을 복구해야 시세가 다시 흐른다
                this.replayRegistrations()
                if (!settle.done) {
                  settle.done = true
                  resolve()
                }
              }
              return
            }

            // 실시간 데이터 수신
            if (response.trnm === 'REAL') {
              // 정상적으로 데이터가 흐르면 연결이 안정된 것으로 보고 백오프를 리셋한다.
              // (로그인 직후 리셋하면 R10001 핑퐁에서 3초 고정 반복이 된다)
              this.reconnectAttempts = 0

              // 실시간 수신 진단: 타입별 수신 건수를 남긴다.
              // (등록은 성공했는데 데이터가 안 오는 경우를 구분하기 위해)
              const types = (response.data || []).map((d: any) => d?.type).filter(Boolean)
              const summary = types.reduce((acc: Record<string, number>, t: string) => {
                acc[t] = (acc[t] || 0) + 1
                return acc
              }, {})
              this.recentTickCount++
              if (this.recentTickCount <= 3 || this.recentTickCount % 50 === 0) {
                console.log(
                  `[WebSocket] REAL 수신 ${this.recentTickCount}건 — 타입:`,
                  JSON.stringify(summary),
                  '첫 항목:',
                  JSON.stringify(response.data?.[0]?.values ? { type: response.data[0].type, item: response.data[0].item, v10: response.data[0].values['10'], v12: response.data[0].values['12'] } : null)
                )
              }

              // 콜백 함수들 호출
              this.dataCallbacks.forEach((callback) => {
                try {
                  callback(response)
                } catch (error) {
                  console.error('[WebSocket] 콜백 실행 오류:', error)
                }
              })
            }

            // REG 응답 처리
            if (response.trnm === 'REG') {
              if (response.return_code === 0) {
                console.log('[WebSocket] 실시간 시세 등록 성공')
              } else {
                console.error('[WebSocket] 실시간 시세 등록 실패:', response.return_msg)
              }
            }

            // PING이 아닌 경우에만 로그 출력
            if (response.trnm !== 'PING') {
              console.log('[WebSocket] 실시간 시세 서버 응답 수신:', JSON.stringify(response).substring(0, 200))
            }
          } catch (error) {
            console.error('[WebSocket] 메시지 파싱 오류:', error)
          }
        })
      } catch (error) {
        console.error('[WebSocket] 연결 생성 오류:', error)
        reject(error)
      }
    })
  }

  /**
   * WebSocket 메시지 전송
   */
  sendMessage(message: any): void {
    if (this.connected && this.websocket && this.websocket.readyState === WebSocket.OPEN) {
      const messageStr = JSON.stringify(message)
      this.websocket.send(messageStr)
      if (message.trnm !== 'PING') {
        console.log(`[WebSocket] 메시지 전송:`, JSON.stringify(message).substring(0, 200))
      }
    } else {
      console.warn('[WebSocket] WebSocket 연결이 없습니다.')
    }
  }

  /**
   * 실시간 시세 등록
   * @param items 종목코드 배열 (예: ['005930', '000660'])
   * @param types 실시간 항목 타입 배열 (예: ['00'] - 주식체결)
   * @param grpNo 그룹번호 (기본값: '1')
   * @param refresh 기존등록유지여부 (기본값: '1')
   */
  registerRealTime(
    items: string[],
    types: string[] = ['0B'],
    grpNo: string = '1',
    refresh: string = '1'
  ): void {
    // 그룹별 등록 상태를 기억한다 (재연결 시 복구용)
    const group = this.registrations.get(grpNo) || { items: new Set<string>(), types: new Set<string>() }
    if (refresh === '0') {
      // 기존 등록을 전부 해지하고 새로 등록하는 요청
      group.items.clear()
    }
    items.forEach((item) => group.items.add(item))
    types.forEach((type) => group.types.add(type))
    this.registrations.set(grpNo, group)

    if (!this.loggedIn) {
      console.warn('[WebSocket] 로그인되지 않아 실시간 시세를 등록할 수 없습니다. (재연결 시 자동 등록)')
      return
    }

    const registerPacket = {
      trnm: 'REG',
      grp_no: grpNo,
      refresh: refresh,
      data: [
        {
          item: items,
          type: types,
        },
      ],
    }

    console.log(`[WebSocket] 실시간 등록: grp=${grpNo}, ${items.length}개 종목, type=${types.join(',')}`)
    this.sendMessage(registerPacket)
  }

  /**
   * 미국주식 실시간 등록 (type FE — 실시간 체결가)
   *
   * ⚠️ 미국 실시간은 경로가 `/api/us/websocket`으로 다르고,
   *    item이 [{ jmcode, stex_tp }] 형식이다.
   *    국내 경로(/api/dostk/websocket)에 '0B'로 등록하면 return_code=0이지만
   *    데이터가 오지 않는다.
   */
  registerUsRealTime(
    items: Array<{ jmcode: string; stex_tp: string }>,
    types: string[] = ['FE'],
    grpNo: string = '10',
    refresh: string = '1'
  ): void {
    // 재연결 복구용으로 기억한다 (item은 객체이므로 문자열 키로 보관)
    const group = this.usRegistrations.get(grpNo) || { items: new Map<string, string>(), types: new Set<string>() }
    if (refresh === '0') group.items.clear()
    items.forEach((it) => group.items.set(it.jmcode, it.stex_tp))
    types.forEach((type) => group.types.add(type))
    this.usRegistrations.set(grpNo, group)

    if (!this.usLoggedIn) {
      console.warn('[WebSocket] 미국 WebSocket 로그인 전이라 등록을 보류합니다. (재연결 시 자동 등록)')
      return
    }

    this.sendUsMessage({
      trnm: 'REG',
      grp_no: grpNo,
      refresh,
      data: [{ item: items, type: types }],
    })
    console.log(`[WebSocket/US] 실시간 등록: grp=${grpNo}, ${items.length}개 종목, type=${types.join(',')}`)
  }

  /** 미국 WebSocket 메시지 전송 */
  sendUsMessage(message: any): void {
    if (this.usSocket && this.usSocket.readyState === WebSocket.OPEN) {
      this.usSocket.send(JSON.stringify(message))
    } else {
      console.warn('[WebSocket/US] 미국 WebSocket이 연결되지 않았습니다.')
    }
  }

  /**
   * 재연결 후 기억해둔 등록을 복구한다.
   * 이게 없으면 끊겼다 돌아온 뒤로는 시세가 영구히 오지 않는다.
   */
  private replayRegistrations(): void {
    if (this.registrations.size === 0) return

    console.log(`[WebSocket] 등록 복구 시작 (${this.registrations.size}개 그룹)`)
    this.registrations.forEach((group, grpNo) => {
      const items = Array.from(group.items)
      const types = Array.from(group.types)
      if (items.length === 0 || types.length === 0) return

      // 서버는 재연결로 상태가 비었으므로 refresh '0'(새로 등록)으로 보낸다
      this.sendMessage({
        trnm: 'REG',
        grp_no: grpNo,
        refresh: '0',
        data: [{ item: items, type: types }],
      })
      console.log(`[WebSocket] 등록 복구: grp=${grpNo}, ${items.length}개 종목`)
    })
  }

  /**
   * 실시간 데이터 콜백 등록
   */
  onRealTimeData(callback: RealTimeDataCallback): () => void {
    this.dataCallbacks.add(callback)
    // 콜백 제거 함수 반환
    return () => {
      this.dataCallbacks.delete(callback)
    }
  }

  /**
   * PING 인터벌 시작
   */
  private startPingInterval(): void {
    this.stopPingInterval()
    // 30초마다 PING 전송 (키움증권 서버가 PING을 보내면 자동으로 응답)
    this.pingInterval = setInterval(() => {
      // 서버가 PING을 보내면 자동으로 응답하므로 여기서는 아무것도 하지 않음
    }, 30000)
  }

  /**
   * PING 인터벌 중지
   */
  private stopPingInterval(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval)
      this.pingInterval = null
    }
  }

  /**
   * WebSocket 연결 종료
   * 주의: dataCallbacks는 지우지 않는다. 재연결해도 서버의 브로드캐스트 리스너가 살아 있어야 한다.
   */
  disconnect(): void {
    this.stopPingInterval()
    if (this.websocket) {
      this.websocket.removeAllListeners()
      this.websocket.close()
      this.websocket = null
    }
    this.connected = false
    this.loggedIn = false
    console.log('[WebSocket] 연결 종료')
  }

  /**
   * 미국주식 실시간 WebSocket 연결 (/api/us/websocket)
   * LOGIN → (로그인 성공 시) 기억해둔 등록 복구
   */
  async connectUs(socketUrl: string, accessToken: string, tokenProvider?: () => Promise<string>): Promise<void> {
    if (this.usSocket && this.usLoggedIn) {
      console.log('[WebSocket/US] 이미 연결되어 있습니다.')
      return
    }

    this.usToken = accessToken
    if (tokenProvider) this.usTokenProvider = tokenProvider
    // 새 연결 요청이므로 '중복 접속으로 종료됨' 플래그를 해제한다
    this.usUsDisplaced = false

    return new Promise((resolve, reject) => {
      try {
        console.log(`[WebSocket/US] 연결 시도: ${socketUrl}`)
        this.usSocket = new WebSocket(socketUrl)
        const settle = { done: false }

        this.usSocket.on('open', () => {
          console.log('[WebSocket/US] 서버와 연결되었습니다.')
          this.sendUsMessage({ trnm: 'LOGIN', token: accessToken })
        })

        this.usSocket.on('error', (error) => {
          console.error('[WebSocket/US] 연결 오류:', error)
          this.usLoggedIn = false
          if (!settle.done) {
            settle.done = true
            reject(error)
          }
        })

        this.usSocket.on('close', () => {
          console.log('[WebSocket/US] 연결이 종료되었습니다.')
          this.usLoggedIn = false
          if (this.usUsDisplaced) {
            console.log('[WebSocket/US] 중복 접속으로 종료되어 자동 재연결을 건너뜁니다.')
            return
          }
          if (!this.usSocketUrl) return
          const delay = Math.min(3000 * Math.pow(2, this.usReconnectAttempts), 30000)
          this.usReconnectAttempts++
          setTimeout(() => {
            if (!this.usLoggedIn && this.usSocketUrl) {
              void this.connectUs(this.usSocketUrl, this.usToken || accessToken).catch(() => undefined)
            }
          }, delay)
        })

        this.usSocket.on('message', (raw: WebSocket.Data) => {
          try {
            const msg: any = JSON.parse(raw.toString())

            if (msg.trnm === 'PING') {
              this.sendUsMessage(msg)
              return
            }

            if (msg.trnm === 'LOGIN') {
              if (msg.return_code !== 0) {
                console.error('[WebSocket/US] 로그인 실패:', msg.return_msg)
                if (!settle.done) {
                  settle.done = true
                  reject(new Error(msg.return_msg || '미국 WebSocket 로그인 실패'))
                }
                return
              }
              console.log('[WebSocket/US] 로그인 성공')
              this.usLoggedIn = true
              this.usReconnectAttempts = 0
              this.usSocketUrl = socketUrl
              this.replayUsRegistrations()
              if (!settle.done) {
                settle.done = true
                resolve()
              }
              return
            }

            // SYSTEM: R10001 이면 다른 곳에서 접속한 것 → 재연결 금지
            if (msg.trnm === 'SYSTEM') {
              if (String(msg.code) === 'R10001') {
                this.usUsDisplaced = true
                console.error('[WebSocket/US] 동일 앱키로 다른 곳에서 접속해 종료되었습니다. 자동 재연결을 중단합니다.')
              }
              return
            }

            if (msg.trnm === 'REG') {
              if (msg.return_code === 0) {
                console.log('[WebSocket/US] 실시간 등록 성공')
              } else {
                console.error('[WebSocket/US] 실시간 등록 실패:', msg.return_msg)
              }
              return
            }

            if (msg.trnm === 'REAL') {
              this.usReconnectAttempts = 0
              const first = msg.data?.[0]
              if (this.usTickCount++ < 3 || this.usTickCount % 50 === 0) {
                console.log(
                  `[WebSocket/US] REAL 수신 ${this.usTickCount}건 — type:`,
                  first?.type,
                  'item:',
                  first?.item,
                  'v10:',
                  first?.values?.['10'],
                  'v12:',
                  first?.values?.['12']
                )
              }
              // 국내 콜백과 동일하게 전달 (클라이언트는 type으로 구분)
              this.dataCallbacks.forEach((callback) => {
                try {
                  callback(msg)
                } catch (error) {
                  console.error('[WebSocket/US] 콜백 실행 오류:', error)
                }
              })
            }
          } catch (error) {
            console.error('[WebSocket/US] 메시지 파싱 오류:', error)
          }
        })
      } catch (error) {
        console.error('[WebSocket/US] 연결 생성 오류:', error)
        reject(error)
      }
    })
  }

  private usTokenProvider: (() => Promise<string>) | null = null
  private usSocketUrl: string | null = null
  private usUsDisplaced: boolean = false
  private usTickCount: number = 0

  /** 연결 복구 시 기억해둔 미국 등록을 다시 올린다 */
  private replayUsRegistrations(): void {
    if (this.usRegistrations.size === 0) return
    this.usRegistrations.forEach((group, grpNo) => {
      const items = Array.from(group.items.entries()).map(([jmcode, stex_tp]) => ({ jmcode, stex_tp }))
      const types = Array.from(group.types)
      if (items.length === 0 || types.length === 0) return
      this.sendUsMessage({ trnm: 'REG', grp_no: grpNo, refresh: '0', data: [{ item: items, type: types }] })
      console.log(`[WebSocket/US] 등록 복구: grp=${grpNo}, ${items.length}개 종목`)
    })
  }

  /**
   * 연결 상태 확인
   */
  isConnected(): boolean {
    return this.connected && this.loggedIn && this.websocket?.readyState === WebSocket.OPEN
  }

  /** 미국 실시간 연결 상태 */
  isUsConnected(): boolean {
    return this.usLoggedIn && this.usSocket?.readyState === WebSocket.OPEN
  }

  /**
   * 미국 실시간 소켓만 닫는다.
   * 키움은 계좌당 세션이 1개라, 국내로 전환할 때 반드시 이걸 닫아야
   * 서로 R10001로 끊는 일이 없다.
   */
  disconnectUs(): void {
    // 자동 재연결이 되살리지 않도록 displaced로 표시한 뒤 닫는다
    this.usUsDisplaced = true
    this.usLoggedIn = false
    if (this.usSocket) {
      this.usSocket.removeAllListeners()
      try {
        this.usSocket.close()
      } catch {
        // 이미 닫힘
      }
      this.usSocket = null
    }
    this.usSocketUrl = null
    console.log('[WebSocket/US] 연결 종료 (시장 전환)')
  }

  /** 중복 접속(R10001)으로 밀려났는지 */
  isDisplaced(): boolean {
    return this.displaced
  }

  /** 밀려났을 때 사용자에게 알릴 콜백 등록 */
  onDisplaced(callback: (message: string) => void): void {
    this.displacedCallback = callback
  }

  /**
   * 로그인 상태 확인
   */
  isLoggedIn(): boolean {
    return this.loggedIn
  }
}

