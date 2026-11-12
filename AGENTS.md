# 메신저 캘린더 개발과 배포

공개 저장소에는 앱 소스, 가상 자료로 실행하는 시험, 설치·사용 설명을 둔다. 대화 인용, 개인 경로, 내부 검증 기록, 학교 전용 주소, 실제 쪽지와 첨부는 문서·주석·커밋·릴리스에 넣지 않는다. 기여 전에 커밋에 표시될 이메일을 확인한다.

## 실행과 검증

Windows에서 `school-calendar`로 이동한 뒤 `npm ci`, `npm test`, `npm start`를 실행한다. 화면 시험은 가상 데이터로 진행한다. 실제 계정과 발송은 사용자가 명시적으로 지정한 경우에만 사용한다.

## 0.7.3 배포

저장소 루트에서 PowerShell로 실행한다. 구버전의 빌드 옵션은 해당 버전 스크립트에서 확인한다.

```powershell
.\tools\build-zip.ps1 -Patch
.\tools\build-zip.ps1 -Goe -Patch
.\tools\build-zip.ps1 -Seoryong
.\tools\build-zip.ps1 -Goe -Seoryong
```

- 일반판 새 설치는 OpenAI 개인 API가 기본이다. 학교판은 팩트챗을 먼저 보여 준다. 학교판 표시는 유지하고 내부 안내 주소는 배포 파일에 넣지 않는다.
- 브리티는 `rndosd/brity-assistant-public`과 `update.json`, GOE는 `rndosd/goe-messenger-calendar`와 `update-goe.json`을 쓴다. 일반판에는 설치 ZIP, 패치 ZIP과 업데이트 정보만 올린다. 학교판 설치 ZIP은 일반판의 최신 릴리스와 별도로 제공한다.
- 공개하기 전에 설치와 이전 버전 업데이트를 가상 자료로 시험한다. 개인 데이터·개발 기록·학교 안내 주소가 빠졌는지 확인한다. 공개 후 두 제품의 설치 파일, 최신 버전과 업데이트 정보의 SHA-256을 확인한다. 학교망 업데이트 주소에서도 같은 패치를 받아 확인한다.
- 한국 시각으로 GOE 일반판은 2026년 12월 31일까지, 두 제품의 학교판은 2027년 1월 7일까지 신규 배포한다. 기존 다운로드는 유지한다.

설치 방법과 권한은 [사용 안내](README.md)를 확인한다.
