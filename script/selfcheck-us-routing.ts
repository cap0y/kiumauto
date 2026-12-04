// 미국주식 종목코드 판별 점검: npx tsx script/selfcheck-us-routing.ts
import assert from 'assert'
import { isUsTicker, resolveMarket } from '../server/services/kiwoomService'

// 국내 6자리 숫자는 절대 미국주식으로 분류되면 안 된다.
// (317120을 미국으로 보내면 "미국주식 거래소를 찾을 수 없습니다" 오류가 난다)
for (const kr of ['005930', '317120', '000660', '035420', '123456']) {
  assert.equal(isUsTicker(kr), false, `국내코드 ${kr}가 미국으로 분류됨`)
  // 시장 선택이 US여도 국내 코드는 국내로 라우팅돼야 한다
  assert.equal(resolveMarket(kr, 'US'), 'KR', `국내코드 ${kr}가 US 선택 때문에 미국으로 감`)
  assert.equal(resolveMarket(kr, 'KR'), 'KR')
  assert.equal(resolveMarket(kr, undefined), 'KR')
}

// 미국 티커는 통과해야 한다
for (const us of ['AAPL', 'NVDA', 'BRK.B', 'TSLA', 'GPUS', 'MSTU']) {
  assert.equal(isUsTicker(us), true, `미국티커 ${us}가 거부됨`)
  assert.equal(resolveMarket(us, undefined), 'US')
  assert.equal(resolveMarket(us, 'US'), 'US')
}

// 소문자 입력도 허용한다 (사용자가 직접 입력할 수 있다)
assert.equal(isUsTicker('aapl'), true)
assert.equal(resolveMarket('aapl', undefined), 'US')

// 판별 불가한 값은 시장 선택을 따른다
assert.equal(resolveMarket('', 'US'), 'US')
assert.equal(resolveMarket('', undefined), 'KR')

// 빈 값/특수문자만은 거부
assert.equal(isUsTicker(''), false)
assert.equal(isUsTicker('  '), false)
assert.equal(isUsTicker('@@@'), false)

console.log('OK: 미국주식 종목코드 판별/라우팅 통과')
