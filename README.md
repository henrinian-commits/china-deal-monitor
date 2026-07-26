# china-deal-monitor

중국어권 개발자 커뮤니티(V2EX, LINUX DO 등)에서 **AI·클라우드 무료 크레딧, 할인, 가격 오류** 글을 찾아
한국어로 정리해 **Telegram** 으로 알려주는 봇입니다. Cloudflare Workers 위에서 동작합니다.

> **먼저 알아두실 것**
> 이 봇이 보내는 알림은 **커뮤니티 게시글이 주장하는 내용**입니다. 봇이 공식 페이지를 확인한 것이 아닙니다.
> 그래서 모든 알림에 `[커뮤니티 게시글 주장·미검증]` 표시가 붙습니다. 반드시 원문과 공식 페이지를 직접 확인하세요.

---

## 1. 무슨 일이 일어나나요 (전체 흐름)

```
20분마다 자동 실행
   ↓
지금 확인할 차례인 게시판만 고름   (게시판마다 20분/40분/60분 주기)
   ↓
게시판의 공개 피드를 읽어옴        (로그인·우회 없음)
   ↓
이미 본 글인지 확인 → 처음 보는 글만 통과   (중복 제거)
   ↓
키워드 규칙으로 1차 거르기          (AI 비용을 아끼기 위해)
   ↓
살아남은 글만 AI 가 읽고 한국어로 요약
   ↓
결과 형식이 올바른지 검사           (이상하면 알림을 보내지 않음)
   ↓
Telegram 으로 전송                 (같은 글은 딱 한 번만)
```

## 2. 지금 상태 (중요)

**배포 주소**: https://china-deal-monitor.egtytb00.workers.dev

| 항목               | 상태                                                 |
| ------------------ | ---------------------------------------------------- |
| 코드·테스트·문서   | ✅ 완료 (테스트 180개 통과)                          |
| Cloudflare 배포    | ✅ **배포됨** — 20분 cron 동작 중                    |
| 소스 접근성 검증   | ⚠️ **부분 성공** — V2EX 5개 통과, LINUX DO 전부 차단 |
| 수집 대상 게시판   | ⚠️ **1개만 켜짐** (V2EX 优惠信息)                    |
| Telegram 실제 전송 | ⬜ **꺼져 있음(dry-run)** — 봇 토큰을 넣어야 켜짐    |
| 장기 안정성        | ❓ **미확인** — 아래 경고 참고                       |

> ### ⚠️ 아직 "잘 돌아간다"고 말할 수 없습니다
>
> 검증 중에 V2EX 가 **요청이 몰리면 Cloudflare 를 차단**한다는 것을 확인했습니다.
> 처음에는 200(정상)이었는데, 5분간 11번 진단 요청을 보낸 뒤로는 403(차단)이 됩니다.
>
> 실제 운영은 20분에 1회라 진단 때와는 부하가 전혀 다릅니다. 그래도
> **며칠 지켜보기 전에는 "V2EX 수집이 실제로 된다"고 말할 수 없습니다.**
>
> **지금 하실 일: 아무것도 하지 마세요.** 봇이 20분마다 알아서 돕니다.
> 2~3일 뒤 [docs/source-verification.md](docs/source-verification.md) 0장의 성공률 쿼리로 판정하세요.
> 진단(`/admin/probe`)을 반복해서 돌리면 오히려 차단을 부릅니다.

검증되지 않은 게시판이 꺼져 있는 것은 실수가 아니라 **의도된 안전장치**입니다.

## 3. 처음 한 번만 하는 준비

### 3-1. 필요한 것 설치

```bash
cd China_bot
npm install
```

### 3-2. 잘 만들어졌는지 확인 (인터넷·계정 불필요)

```bash
npm run lint        # 코드 스타일 검사
npm run typecheck   # 타입 오류 검사
npm test            # 자동 테스트 180개
npm run build       # 실제로 배포 가능한 형태로 빌드되는지 확인
```

네 개 모두 통과하면 코드는 정상입니다.

### 3-3. 비밀값 파일 만들기 (로컬 개발용)

```bash
cp .dev.vars.example .dev.vars
```

`.dev.vars` 는 git 에 올라가지 않습니다. 지금은 비워 둬도 됩니다.

## 4. Cloudflare 배포 (이미 완료됨)

아래 작업은 **이미 끝나 있습니다.** 다른 계정에 새로 올릴 때만 필요합니다.
자세한 단계는 **[docs/operations.md](docs/operations.md)** 에 화면 순서대로 적어 두었습니다.

<details>
<summary>새 계정에 처음 올릴 때 (펼치기)</summary>

```bash
npx wrangler login                                   # 브라우저에서 Cloudflare 로그인
npx wrangler d1 create china-deal-monitor            # 데이터베이스 생성 → 출력된 id 를 wrangler.jsonc 에 붙여넣기
npx wrangler queues create china-deal-jobs           # 작업 대기열 생성
npx wrangler queues create china-deal-jobs-dlq       # 실패한 작업 보관용
npm run db:migrate:remote                            # 표(테이블) 만들기
npm run db:seed:remote                               # 게시판 목록 넣기 (전부 꺼진 상태)
npx wrangler secret put ADMIN_TOKEN                  # 관리용 비밀번호 설정
npm run deploy                                       # 배포
```

</details>

현재 배포된 리소스:

| 리소스    | 값                                              |
| --------- | ----------------------------------------------- |
| Worker    | `china-deal-monitor`                            |
| 주소      | https://china-deal-monitor.egtytb00.workers.dev |
| D1 DB     | `china-deal-monitor` (APAC 리전)                |
| 큐        | `china-deal-jobs` + `china-deal-jobs-dlq`       |
| Cron      | `*/20 * * * *`                                  |
| 관리 토큰 | `.admin-token.txt` 에 저장 (git 에 안 올라감)   |

## 5. 다음에 하실 일

1. **2~3일 그냥 두기** — 봇이 20분마다 알아서 수집합니다.
   그동안 V2EX 가 Cloudflare 를 계속 받아 주는지 데이터가 쌓입니다.
2. **성공률 확인** — [docs/source-verification.md](docs/source-verification.md) 0장의 쿼리 실행
3. **Telegram 봇 만들고 연결** — [docs/operations.md](docs/operations.md) 의 "Telegram 봇 만들기"
4. **dry-run 으로 며칠 지켜본 뒤** 실제 전송으로 전환

## 6. 명령어 모음

| 명령                                   | 하는 일                                    |
| -------------------------------------- | ------------------------------------------ |
| `npm run dev`                          | 내 컴퓨터에서 실행 (http://localhost:8787) |
| `npm test`                             | 자동 테스트                                |
| `npm run lint` / `npm run typecheck`   | 코드 검사                                  |
| `npm run build`                        | 배포 없이 빌드만 확인                      |
| `npm run deploy`                       | Cloudflare 에 배포                         |
| `npm run db:migrate:local` / `:remote` | 데이터베이스 표 만들기                     |
| `npm run db:seed:local` / `:remote`    | 게시판 목록 넣기                           |

## 7. 관리 주소

| 주소                          | 인증   | 하는 일                                    |
| ----------------------------- | ------ | ------------------------------------------ |
| `GET /health`                 | 불필요 | 살아 있는지만 확인 (내부 정보 없음)        |
| `GET /admin/status`           | 필요   | 채널 상태, 오늘 사용량, 대기 중인 알림 수  |
| `GET /admin/channels`         | 필요   | 게시판 목록과 각각의 검증 상태             |
| `POST /admin/probe`           | 필요   | 소스 접근성 진단 (⚠️ 남용하면 차단됩니다)  |
| `POST /admin/channels/enable` | 필요   | 검증된 게시판 켜기/끄기                    |
| `POST /admin/run`             | 필요   | 20분 주기를 기다리지 않고 즉시 1회 실행    |
| `POST /admin/reanalyze`       | 필요   | 저장된 글을 현재 모델로 다시 분석 (비교용) |

토큰은 `.admin-token.txt` 에 있습니다. 쓰는 법:

```bash
W=https://china-deal-monitor.egtytb00.workers.dev
T=$(cat .admin-token.txt)
curl -s -H "Authorization: Bearer $T" $W/admin/status
```

인증은 `Authorization: Bearer <ADMIN_TOKEN>` 또는 `X-Admin-Token: <ADMIN_TOKEN>` 헤더로 합니다.
`ADMIN_TOKEN` 을 설정하지 않으면 `/admin/*` 는 전부 막힙니다.

## 8. 문서

| 문서                                                       | 내용                                   |
| ---------------------------------------------------------- | -------------------------------------- |
| [docs/architecture.md](docs/architecture.md)               | 구조와 설계 결정 이유                  |
| [docs/source-verification.md](docs/source-verification.md) | Phase 0 검증 절차와 현재 검증 상태     |
| [docs/operations.md](docs/operations.md)                   | 배포·운영·장애 대응·Telegram 봇 만들기 |
| [docs/backlog.md](docs/backlog.md)                         | 이번에 일부러 넣지 않은 기능들         |

## 9. 하지 않는 일

- 로그인이 필요한 페이지를 읽지 않습니다.
- CAPTCHA, Cloudflare 차단, 접속 제한을 우회하지 않습니다.
- 프록시를 돌리거나 브라우저인 척하지 않습니다.
- AI 가 알려준 링크를 자동으로 방문하지 않습니다.
- 확인하지 않은 내용을 "확인됨"이라고 표시하지 않습니다.
