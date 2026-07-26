import { applyD1Migrations, env } from "cloudflare:test";

// 각 테스트 파일이 격리된 D1 인스턴스를 받으므로, 시작 전에 마이그레이션을 적용한다.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
