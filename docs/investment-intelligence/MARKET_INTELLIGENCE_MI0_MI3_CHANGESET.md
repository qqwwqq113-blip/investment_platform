# Market Intelligence MI-0 ~ MI-3 변경 기록

## 범위

- 기존 자산관리, 거래, 포트폴리오 성과, QQQ 전략 및 연구실 동작은 유지한다.
- `시장 분석`의 기본 화면에 미국 거시경제·금융시장 모니터를 추가한다.
- 미확보 관측값은 보간하거나 임의값으로 채우지 않는다.

## 데이터 계약

FRED 공개 시계열 `DGS2`, `DGS10`, `T10Y2Y`, `VIXCLS`, `M2SL`, `DFEDTARL`, `DFEDTARU`, `WALCL`, `CPIAUCSL`, `PCEPILFE`, `UNRATE`, `BAMLH0A0HYM2`, `SP500`, `NASDAQ100`을 사용한다.

- 카드: 최신 유효 관측값, 직전 또는 전년 대비 변화, 관측일, 발표 주기, 원문 링크
- 연준 기준금리: 카드에는 목표 범위 하단~상단, 비교 차트에는 상단 금리
- 비교: 최대 3개, 1·3·5·10년, 원값·시작점 100·시작점 대비 변화
- 캐시: Worker 메모리 6시간 및 기존 Supabase 프로젝트의 전용 테이블
- 장애: FRED 실패 시 Supabase 캐시만 사용하며 둘 다 없으면 `데이터 없음`

## API

- `GET /api/macro/overview`
- `GET /api/macro/series?ids=us10y,vix,sp500&period=3Y`

두 API 모두 기존 대시보드 세션 인증을 통과해야 한다.

## Supabase

`20261121_market_intelligence.sql`은 `market_observations`, `market_series_status`를 추가한다. 두 테이블은 RLS를 활성화하며 브라우저 직접 접근 정책을 만들지 않는다. 기존 포트폴리오 테이블과 함수는 변경하지 않는다.

## 검증

- 필수 지표 13개 및 연준 목표 범위 정의 단위 테스트
- 데스크톱, 태블릿, 모바일 및 라이트·다크 회귀 테스트
- 태블릿에서는 비교 차트를 카드/필터보다 먼저 배치
- 기존 포트폴리오·QQQ 분석 탭 전체 회귀 테스트
