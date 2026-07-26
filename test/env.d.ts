import type { D1Migration } from "@cloudflare/vitest-pool-workers";
import type { Env as AppEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    /**
     * `cloudflare:test` 의 `env` 타입.
     * 바인딩 정의는 src/env.ts 를 단일 출처로 삼고, 테스트 전용 바인딩만 여기서 추가한다.
     */
    interface Env extends AppEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

/** vitest 의 `?raw` import (fixture 파일을 문자열로 읽는다) */
declare module "*?raw" {
  const content: string;
  export default content;
}

export {};
