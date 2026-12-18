# my-boards-web — 내 보드

업무 보드 · 생활 보드 · 사생활 노트를 PC와 모바일 웹 브라우저에서 열어 보고, 체크·추가·수정·삭제하는
정적 웹앱입니다. 빌드 도구 없이 GitHub Pages 에 그대로 올라갑니다.

> **공개 저장소입니다.** 보드 내용·개인정보·비밀값은 이 저장소 파일에 두지 않습니다.
> 실제 데이터는 인증 보호된 중계 서버(`ai-office-relay`)의 `/api/boards` 에만 저장되고,
> 허용된 Google 계정으로 로그인한 뒤에만 조회·수정됩니다.

```
index.html   화면 골격 (로그인 게이트 + 보드 탭 + 대화상자)
styles.css   모바일(390px) 우선 · 넓은 화면 2단 그리드 · 라이트/다크 테마
config.js    GOOGLE_CLIENT_ID / RELAY_BASE_URL — 공개 값만. 비밀값 금지
app.js       로그인 · 보드 렌더링 · 서버 동기화 · 로컬 백업 · 가져오기/내보내기
.nojekyll    Jekyll 처리 건너뛰기
```

## 1. 설정 (config.js)

```js
window.MY_BOARDS_CONFIG = {
  GOOGLE_CLIENT_ID: '<Google OAuth 웹 클라이언트 ID — 공개 값>',
  RELAY_BASE_URL: 'https://ai-office-relay-8k41.onrender.com',
};
```

- `GOOGLE_CLIENT_ID` 는 브라우저에 노출되는 공개 값입니다. **클라이언트 시크릿은 절대 넣지 않습니다.**
  `ai-office-web` 과 같은 OAuth 클라이언트를 씁니다(승인된 JavaScript 원본이 `https://leedongx3-commits.github.io` 로 같음).
- `RELAY_BASE_URL` 은 `ai-office-relay` 주소입니다.
- 중계 서버의 `ALLOWED_EMAILS` 에 없는 Google 계정은 `403` 으로 거절됩니다.

## 2. 동작

- **로그인**: Google Identity Services 로 ID 토큰을 받아 `POST /api/auth/google` 에 보내고,
  24시간 세션 토큰만 `sessionStorage` 에 보관합니다. API 가 `401` 을 돌려주면 즉시 로그아웃합니다.
- **탭**: 💼 업무 보드 / 🏡 생활 보드 / 🔐 사생활 노트
- **보드 API**
  - `GET /api/boards` — 세 보드의 최신 저장 상태
  - `PUT /api/boards/{board_id}` — 보드 본문(JSON) 저장
- **항목 조작**: 상태 순환(진행중 → 대기중 → 완료) / 체크 토글 / 새 항목 추가 / 인라인 수정 / 삭제(되돌리기 7초)
- **검색**: 지금 보고 있는 보드 안에서 제목·메모·태그·안내 문구 필터링
- **백업**: 현재 보드 JSON 내보내기 / JSON 가져오기(덮어쓰기 확인 후)
- **동기화**: 변경 즉시 디바운스 후 서버에 `PUT`, 실패하면 상단 상태 표시를 눌러 다시 시도
- **로컬 백업**: 로그인 사용자별로 `localStorage` 에 백업. 로그아웃 시 체크박스로 로컬 백업 삭제 선택
  (기본 체크). 세션 만료로 로그아웃되면 로그인 화면에서 남은 로컬 백업을 삭제할 수 있습니다.

## 3. GitHub Pages 배포

`main` 브랜치 루트(`/`)를 그대로 배포합니다.

```bash
gh api -X POST /repos/leedongx3-commits/my-boards-web/pages \
  -f build_type=legacy -f 'source[branch]=main' -f 'source[path]=/'
```

- 주소: <https://leedongx3-commits.github.io/my-boards-web/>
- 검색엔진 색인 방지를 위해 `noindex` 메타 태그가 들어 있습니다.

## 4. 로컬에서 확인

```bash
python3 -m http.server 5500
# http://localhost:5500
```

로컬에서는 실제 Google 로그인 대신 브라우저의 `fetch` 를 모킹해 화면만 확인하는 방법이 간단합니다.
