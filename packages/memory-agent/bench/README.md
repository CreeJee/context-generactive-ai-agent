# bench

`tools.bench.ts` 하나가 `list_files`, `search_files`, `read_file`의 지연 시간을 잽니다. 모델, HTTP, UI 없이 도구 실행 경계에서 마지막 페이지까지 넘기며 잽니다.

- 실행: `packages/memory-agent`에서 `vp test bench --dir bench`
- OS 임시 디렉터리에 합성 저장소 두 개(plain, git. 파일 3,000개와 6,000줄짜리 `big.txt`)를 만들고, 끝나면 지웁니다.
- 가짜 임베더와 메모리 안의 비밀 저장소를 씁니다. 실제 임베딩 모델과 키체인은 쓰지 않습니다.
- git 저장소는 사용자 git 설정을 무시하고 만듭니다.
