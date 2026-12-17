# Pixel Agent Office

**Claude Code 세션을 위한 픽셀 아트 사무실.**

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-support-FFDD00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/thomas.kang)

[English](README.md)

저장소 이름은 "Pixel Agent Office"이고, 앱 이름은 **Pixel Office**입니다(창, 메뉴, 번들, 데이터
폴더 모두 이 이름을 씁니다).

Pixel Office는 이 Mac에서 돌고 있는 Claude Code 세션을 코드로 그린 픽셀 아트 사무실의 캐릭터로
보여 주는 작은 macOS 데스크톱 앱(Electron)입니다. 세션마다 책상 묶음 하나, 서브에이전트마다
캐릭터 하나가 배정됩니다. 캐릭터는 타이핑하고, 읽고, 서버 랙으로 걸어가고, 도구 호출이 승인을
기다리면 손을 듭니다. 메뉴 막대 아이콘과 (선택) 알림이 기다리는 세션을 알려 주므로 터미널을
오가지 않고 한눈에 확인할 수 있습니다.

![데모 모드의 Pixel Office: 저녁 조명 속 프로젝트 책상 여섯 개, 도구 말풍선이 뜬 캐릭터들, 승인 대기 하나](docs/screenshot.png)

_가상의 프로젝트로 돌린 저녁 시간대 데모 모드입니다. 주황색 `? approve Bash` 말풍선, 색이 바뀐
`ml-pipeline` 책상, `1 waiting` 표시가 도구 승인을 기다리는 세션입니다._

이벤트는 앱 안에서 설치하는 Claude Code [hook](https://code.claude.com/docs/en/hooks)에서 옵니다.
모든 데이터는 이 컴퓨터 안에만 머뭅니다.

## 상태와 요구 사항

- 버전 0.8.x. 개인 프로젝트를 있는 그대로 공개합니다. 미리 빌드했거나 서명한 배포본은 없고,
  소스에서 직접 빌드합니다.
- macOS. Apple Silicon(arm64)에서 확인했고 Intel은 확인하지 않았습니다.
- Node.js ≥ 22.12, npm
- hook을 지원하는 Claude Code
- Command Center를 쓸 때만: `claude` CLI 2.1.302 이상. 로그인 셸의 `PATH`나 `~/.local/bin`,
  `/opt/homebrew/bin`, `/usr/local/bin`에서 찾습니다.

## 소스에서 빌드하고 실행하기

```sh
git clone https://github.com/mckang/pixel-agent-office.git
cd pixel-agent-office
npm install        # Electron 바이너리도 내려받음 (postinstall)
npm run dev        # 개발 모드 (핫 리로드)
```

`npm run dev`는 별도 데이터 폴더(`Pixel Office (dev)`)를 쓰고, 실제 Claude Code 설정에는 hook을
설치하지 않습니다(아래 참고). 평소에 쓰려면 패키지를 만드세요.

```sh
npm run package    # 서명 없는 Pixel Office.app과 .dmg → dist/
```

결과물은 `dist/mac-arm64/Pixel Office.app`과 `dist/Pixel Office-<버전>-arm64.dmg`입니다. 앱을
`/Applications`로 복사하거나 `dist/`에서 바로 실행하세요.

**서명 없는 앱.** Developer ID 서명과 공증(notarization)이 없습니다(Apple Silicon에서 실행하는
데 필요한 ad-hoc 서명만 있음). 직접 빌드한 앱은 보통 경고 없이 열립니다. 다른 Mac으로 복사해서
Gatekeeper가 막으면 앱을 오른쪽 클릭 → 열기, 또는 시스템 설정 → 개인정보 보호 및 보안에서
허용하세요. 직접 빌드한 앱에만 그렇게 하세요.

## 이 컴퓨터에서 바뀌는 것

| 무엇                             | 위치                                                 | 비고                                                                    |
| -------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------- |
| Claude Code hook (확인했을 때만) | `~/.claude/settings.json`                            | 아래 참고                                                               |
| 위 파일의 백업                   | `~/.claude/settings.json.pixel-office-backup-<시각>` | 소유자 전용(0600), 최신 3개만 유지                                      |
| 데이터 폴더(userData)            | `~/Library/Application Support/Pixel Office/`        | `token`, `pixel.sock`, `preferences.json`, Electron 자체 캐시 파일      |
| 세션 녹화                        | `<userData>/recordings/`                             | 하루 한 파일(0600, 폴더 0700), 7일·전체 64 MB까지, Record Sessions로 끔 |
| 로그                             | `~/Library/Logs/Pixel Office/main.log`               | 1 MB에서 교체, 2개 유지, 0600                                           |
| 로컬 이벤트 서버                 | `127.0.0.1:47821`(TCP), `<userData>/pixel.sock`      | 앱이 실행 중일 때만                                                     |
| macOS 알림                       | 시스템 설정 → 알림                                   | 처음 쓸 때 macOS가 권한을 물음                                          |
| 10x 프로젝트 파일                | `<프로젝트>/.10x/state.json`, `status.md`            | 읽기만 하고 쓰지 않음. 세션이 열려 있는 프로젝트만                      |
| `claude -p` 프로세스             | 고른 프로젝트 폴더                                   | Command Center에서 Run을 눌렀을 때만. Stop과 앱 종료 때 멈춤            |

개발 실행(`npm run dev`)은 `~/Library/Application Support/Pixel Office (dev)/`를 쓰고 로그는
`<userData>/logs/main.log`에 남깁니다.

### Claude Code hook

자동으로 설치되는 것은 없습니다. 오른쪽 위 `≡` 버튼으로 패널을 열고 **Claude Code hooks** →
**Install**을 누르세요. 앱이 바뀔 내용을 미리 보여 주고, **Confirm**을 눌러야 파일을 씁니다. 그때
앱은

- `~/.claude/settings.json`을 같은 폴더에 백업하고(소유자 전용, 최신 3개 유지),
- `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`,
  `PostToolUseFailure`, `SubagentStart`, `SubagentStop`, `Notification`, `Stop`마다 `async`
  command hook을 하나씩 추가합니다. 각 명령은 `# pixel-office-hook v1` 표시로 끝납니다.
- 나머지 키와 hook은 그대로 둡니다(JSON 기준; CRLF 줄바꿈은 LF로 바뀜). BOM으로 시작하거나,
  읽기 전용이거나, 올바른 JSON이 아닌 파일은 건드리지 않습니다.

hook은 이벤트를 `/usr/bin/curl`로 Unix 소켓을 통해 앱에 넘기기만 합니다. `async`로 돌고, 1초 안에
포기하고, 출력을 모두 버리고, 항상 0으로 끝나므로 Claude Code를 막거나 동작을 바꾸지 않습니다.
Pixel Office가 실행 중이 아니면 바로 끝납니다.

**hook 제거:** 패널 → Claude Code hooks → **Uninstall** → Confirm. 표시가 붙은 항목만 지웁니다.
앱을 이미 지웠다면 `command`가 `# pixel-office-hook v1`로 끝나는 hook 항목을 직접 지우거나 백업을
되돌리세요.

**전부 제거:** hook을 제거하고 앱을 끝낸 뒤 `Pixel Office.app`,
`~/Library/Application Support/Pixel Office/`, `~/Library/Logs/Pixel Office/`를 지우세요. 원하면
`settings.json.pixel-office-backup-*` 파일도 지웁니다.

### 환경 변수

| 변수                           | 의미                                                                 | 기본값                    |
| ------------------------------ | -------------------------------------------------------------------- | ------------------------- |
| `PIXEL_OFFICE_PORT`            | 이벤트 서버 TCP 포트 (1024–65535 정수, 잘못된 값이면 경고 후 기본값) | `47821`                   |
| `PIXEL_OFFICE_USER_DATA`       | 데이터 폴더 (토큰, 소켓, 설정, 단일 인스턴스 잠금)                   | 위 표 참고                |
| `PIXEL_OFFICE_CLAUDE_SETTINGS` | hook 패널이 고치는 Claude Code 설정 파일 (개발 빌드에서도 패널을 켬) | `~/.claude/settings.json` |

## 개인정보

- **로컬 전용.** 서버는 `127.0.0.1`과 데이터 폴더 안의 Unix 소켓(폴더 0700, 소켓 0600)에서만
  받습니다. 어떤 데이터도 밖으로 보내지 않으며, 원격 측정과 업데이트 확인도 없습니다.
- **토큰.** `POST /events`에는 `X-Pixel-Office-Token` 헤더가 필요합니다. 토큰은 설치마다 무작위로
  만들어져 `<userData>/token`(0600)에 저장되고, hook이 실행될 때 읽습니다. `settings.json`이나
  명령줄에는 들어가지 않고 로그에도 남지 않습니다. `Origin`이나 `Sec-Fetch-*` 헤더가 붙은
  요청(브라우저 페이지)은 거부합니다.
- **남기는 것.** 정해진 필드만 메모리에 둡니다: 세션 id, 프로젝트 이름(작업 폴더의 마지막 이름),
  이벤트 종류, 에이전트 종류, 도구 이름, 짧은 표시용 대상(파일의 이름, 명령의 첫 단어 — 비밀이
  들어 있을 수 있으면 `(command)`, URL의 호스트). 프롬프트, 도구 입력과 출력, transcript 경로,
  검색어는 받는 즉시 버립니다. 동작 로그에는 이벤트 내용이 들어가지 않습니다.
- **녹화하는 것.** Record Sessions가 켜져 있으면(기본값) 받은 이벤트를 다시보기용으로 녹화 폴더에도
  씁니다. 필드는 더 적습니다: 시각, 이벤트 종류, 세션·에이전트 id, 에이전트 종류, 프로젝트 이름,
  도구 이름, 알림 종류. 대상, 명령, 프롬프트, 경로, Command Center 작업 내용은 녹화하지 않습니다.
  녹화를 끄거나 모든 녹화를 지우는 것은 View 메뉴나 메뉴 막대에서 합니다.
- **10x 보드.** 각 세션의 작업 폴더는 그 프로젝트의 `.10x/` 파일을 읽으려고 main 프로세스에만
  둡니다. 창에는 프로젝트 이름만 전달됩니다.
- **Command Center.** 작업은 고른 폴더에서 사용자 자신의 `claude -p`로, 사용자의 Claude Code 설정
  그대로 실행됩니다. 앱은 권한 건너뛰기나 모두 허용 같은 옵션을 넘기지 않습니다. 승인이 필요한
  도구 호출은 앱에서 Allow / Deny를 기다리고, 5분이 지나거나 실행을 멈추거나 앱이 끝나면
  거부됩니다. 폴더에서 처음 실행할 때 그 폴더를 신뢰할지 묻고, 내가 소유한 폴더만 쓸 수 있습니다.
  작업 내용, 도구 입력과 결과는 로그에 남기지 않습니다.
- **Hide targets.** 화면을 공유하기 전에 _Hide targets_(패널 → Settings 또는 메뉴 막대)를 켜면
  말풍선에는 도구 이름만 나오고 대상은 모두 `hidden`으로 표시됩니다.

## 기능

- **사무실 화면.** 세션마다 책상 묶음 하나(8개까지, 넘치면 `+N`), 에이전트마다 캐릭터 하나.
  캐릭터는 도구에 맞는 동작(타이핑, 읽기, 랙이나 책장으로 걷기)을 하고 `Edit App.tsx` 같은 말풍선을
  띄웁니다.
- **승인 대기 표시.** 도구 승인을 기다리는 세션에는 깜빡이는 `!`, 색이 바뀐 바닥,
  `? approve <도구>` 말풍선, 이름표의 대기 시간, 상태 막대의 `N waiting` 표시가 붙습니다.
- **메뉴 막대.** 기다리는 세션이 있으면 아이콘이 바뀌고 개수가 표시됩니다. 메뉴에는 기다리는
  세션(프로젝트, 대기 시간)이 먼저 나오고, 누르면 창이 앞으로 나오며 그 세션이 선택됩니다(승인
  자체는 하지 않음). Notifications, Always on top, Compact window, Hide targets, Mute notifications,
  Quit도 있습니다.
- **알림.** 창에 포커스가 없을 때 세션이 승인 대기에 들어가면 macOS 알림 `Approval needed`를
  프로젝트와 도구 이름으로 보냅니다(대상은 넣지 않음). 같은 세션은 60초에 한 번까지입니다. 세션별
  음소거는 상세 패널이나 메뉴 막대에서, 전체 끄기는 Notifications에서 합니다.
- **상세 패널.** 캐릭터를 클릭하면(또는 Tab / Shift+Tab 후 Enter) 프로젝트, 에이전트 종류, 현재
  도구와 대상, 최근 도구, 실행 시간, 대기·조용함 상태가 보입니다. Escape나 빈 바닥 클릭으로 선택을
  해제합니다.
- **세션 목록.** 패널의 세션은 기다리는 세션(오래 기다린 순) → 활성 → 조용한 세션 순입니다. 행을
  누르면 그 세션의 대표 캐릭터가 선택됩니다. 15분 동안 이벤트가 없으면 조용한 세션이 되고
  캐릭터가 흐리게 그려집니다.
- **설정.** View 메뉴와 메뉴 막대에는 Ambient life, Day/night, Record Sessions, Delete All
  Recordings…도 있습니다.
- **Always on top / Compact window.** View 메뉴나 메뉴 막대에서 켭니다. Compact window
  (`Cmd+Shift+C`)는 창을 사무실만 보이는 크기로 줄이고, 다시 누르면 되돌립니다. 위치, 크기, 두
  설정은 재시작 후에도 유지됩니다.
- **hook 무응답 표시.** 설치된 hook에서 세션이 열린 채로 10분 넘게 아무 이벤트도 없으면 상태
  막대에 `no hook events for 12m` 같은 표시가 나옵니다.
- **사무실 생활.** 할 일을 마친 에이전트는 잠시 뒤 쉬러 갑니다. 라운지에서 커피를 마시거나,
  돌아다니거나, 쉬고 있는 다른 에이전트와 이야기합니다. 새 이벤트가 오면 바로 책상으로
  돌아갑니다. 조명은 이 컴퓨터의 시각(새벽, 낮, 저녁, 밤)을 따르고, 일하는 책상에는 타이핑 입자와
  모니터 불빛이 보입니다. macOS의 _동작 줄이기_가 켜져 있으면 사무실 생활은 멈추고, 사무실 생활과
  Day/night는 각각 끌 수 있습니다.
- **10x 화이트보드.** [10x-Team](#만든-방법) 워크플로를 쓰는 프로젝트는 벽의 화이트보드에 세션이
  열려 있는 프로젝트마다 한 줄씩 에픽, 단계, 스토리가 나옵니다. 누르면 그 프로젝트의 스토리 보드가
  보입니다. 서브에이전트 종류가 10x 역할(sde, dba, qa-engineer, e2e-tester, security-engineer,
  sre)이면 색 배지(SDE, DBA, QA, E2E, SEC, SRE)가 붙습니다.
- **Command Center.** 패널의 _Run a task_에서 최근 프로젝트를 고르고(또는 폴더를 직접 고르고)
  작업을 적은 뒤 Run(`Cmd+Enter`)을 누릅니다. 실행의 에이전트는 `▶` 표시와 함께 사무실에
  나타납니다. 승인이 필요하면 도구와 입력 일부를 보여 주는 Allow / Deny 카드가 뜹니다. Stop은
  실행과 그 자식 프로세스를 끝냅니다. 동시에 2개까지 실행할 수 있고, 30분 동안 출력이 없는 실행은
  표시만 하고 끝내지는 않습니다.
- **History와 다시보기.** 패널의 _History_에는 최근 7일의 세션이 프로젝트, 시작 시각, 걸린 시간,
  에이전트 수, 승인 대기 횟수와 함께 나옵니다. 하나를 고르면 사무실에서 다시 재생됩니다. 아래쪽
  `REPLAY` 막대에서 재생/일시정지, 1× / 4× / 16× 속도, 끌어서 옮기는 타임라인을 씁니다. 그동안에도
  실시간 이벤트는 계속 녹화되고, 실시간 세션이 승인을 기다리기 시작하면 막대에
  `Live: approval waiting`이 나타나 한 번 누르면 실시간 화면으로 돌아갑니다.
- **창 닫기.** 창을 닫아도 앱은 메뉴 막대에서 계속 이벤트를 받습니다. 완전히 끝내려면 `Cmd+Q`나
  메뉴 막대의 Quit Pixel Office를 쓰세요.

설정은 `<userData>/preferences.json`(0600)에 저장됩니다. 파일이 깨졌으면 기본값으로 시작합니다
(Hide targets 값을 읽을 수 없으면 Hide targets는 켜짐).

### 테스트 이벤트 보내기

```sh
curl -s -X POST http://127.0.0.1:47821/events \
  -H "X-Pixel-Office-Token: $(cat "$HOME/Library/Application Support/Pixel Office/token")" \
  -H 'Content-Type: application/json' \
  -d '{"hook_event_name":"SessionStart","session_id":"demo","cwd":"/tmp/demo"}'
# → {"accepted":true}  (HTTP 202)
```

`GET /health`는 토큰 없이 응답합니다. curl이나 `node:http`를 쓰세요. Node 내장 `fetch()`는
`Sec-Fetch-Mode`를 보내므로 의도대로 403을 받습니다.

## 개발

```sh
npm run dev            # electron-vite 개발 서버 (HMR)
npm test               # 단위 테스트 (Vitest)
npm run lint           # ESLint
npm run typecheck      # TypeScript (main, renderer, tests)
npm run format:check   # Prettier
npm run test:e2e       # 빌드 후 전체 E2E (병렬 → @serial → @perf)
npm run test:e2e:fast  # 빌드 후 병렬과 @serial 단계 (@perf 제외)
npm run package        # 서명 없는 .app / .dmg → dist/
npm run test:package   # 패키징 후 패키지된 앱 테스트
```

구조: `src/main/`(Electron main: 이벤트 서버, hook 설치기, 상태 저장소, `tenx/` 10x 읽기,
`runs/` Command Center, `replay/` 녹화와 재생), `src/preload/`,
`src/renderer/`(`engine/` Canvas 2D 사무실, `ui/` React 패널), `src/shared/`, `tests/unit/`와
`tests/fixtures/`(기록한 hook 이벤트), `e2e/`(Playwright + Electron).

**E2E 테스트**는 빌드된 앱을 띄웁니다. 앱을 띄울 때마다 임시 데이터 폴더(따라서 토큰, 소켓, 로그,
Claude 설정 파일도 따로)와 빈 포트를 쓰므로 실제 `~/.claude/settings.json`은 건드리지 않습니다.
Playwright project 세 개로 나뉩니다.

| 단계       | 대상                                                                                      | worker                |
| ---------- | ----------------------------------------------------------------------------------------- | --------------------- |
| `parallel` | `@perf` 태그가 없는 테스트, spec 파일 단위로 분배                                         | `PW_WORKERS` (기본 4) |
| `serial`   | `@serial` 태그 테스트(긴 포인터 드래그). `parallel` 다음에 실행                           | 1                     |
| `perf`     | `@perf` 태그 테스트(CPU, fps, 프레임 시간, 지연, 실제 focus/hide). `parallel` 다음에 실행 | 1                     |

- 빌드한 뒤 perf 단계만: `npx playwright test --project=perf --no-deps`
- 시간에 민감한 테스트를 추가하면 제목 끝에 `@perf`를 붙입니다.
- `npm run test:package`는 `e2e/packaged/`를 `dist/`에 대해 worker 1개로 실행합니다.
- `PIXEL_OFFICE_DEMO=1 npm run dev`는 정해진 데모(세션 6개, 에이전트 20명, 승인 대기 하나)를
  보여 줍니다. 위 스크린샷이 이 데모입니다. 데모와 테스트용 스위치는 패키지된 앱에서는
  `PIXEL_OFFICE_USER_DATA`로 격리한 실행이 아니면 무시됩니다.

CI(`.github/workflows/ci.yml`)는 macOS에서 lint, typecheck, format 검사, 단위 테스트를 돌립니다.
E2E는 로그인된 GUI 세션(실제 창, 포커스, 알림)이 필요해서 로컬에서 돌립니다.

## 만든 방법

Pixel Office는 [Claude Code](https://claude.com/claude-code)로 만들었고,
[10x-Team](https://github.com/Jaan-Mustafa/10x-Team)을 고친 역할 기반 워크플로를 썼습니다.
로드맵을 epic과 유저 스토리로 나누고, 아키텍처 결정을 ADR로 남기고, 구현·QA·E2E 확인·보안 리뷰를
각각 다른 agent가 맡는 방식입니다. 이 하네스도 코드와 함께 공개합니다.

- `CLAUDE.md` — Claude Code가 세션마다 읽는 프로젝트 규칙
- `.claude/skills/`, `.claude/agents/`, `.claude/commands/` — 역할과 명령
- `.claude/hooks/` — 워크플로를 강제하는 Python hook
- `.claude/tools/` — [gstack](https://github.com/garrytan/gstack)에서 가져와 고친 브라우저 드라이버 도구

워크플로의 작업 상태(`.10x/`: 로드맵, 스토리, ADR, 리뷰)는 로컬에만 두고 이 저장소에는 넣지
않았습니다. 그래서 여기서 `/10x-team` 같은 명령은 빈 상태에서 시작합니다.

## 후원

Pixel Office가 도움이 되었다면 [커피 한 잔](https://buymeacoffee.com/thomas.kang)으로 응원해 주세요 ☕

## 라이선스

[MIT](LICENSE). `.claude/`의 일부는 10x-Team과 gstack(둘 다 MIT)에서 가져왔습니다.
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)를 보세요. 보안 문제 제보: [SECURITY.md](SECURITY.md).

Anthropic과 관계가 없으며 Anthropic의 보증을 받지 않았습니다. Claude와 Claude Code는 Anthropic의
상표입니다.
