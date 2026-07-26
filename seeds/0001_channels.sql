-- 0001_channels.sql
-- 초기 사이트/채널 후보 등록.
--
-- 중요: 여기 들어 있는 feed_url 은 전부 "검증 대기 중인 후보"다.
--       verification_status = 'unverified', enabled = 0 이므로 스케줄러가 자동으로 수집하지 않는다.
--       배포된 Worker 에서 `POST /admin/probe` 를 돌려 실제로 접근 가능한지 확인한 뒤에만
--       `POST /admin/channels/enable` 로 켠다. 자세한 절차는 docs/source-verification.md 참고.
--
-- 이 파일은 여러 번 실행해도 안전하다 (INSERT OR IGNORE).

-- ===========================================================================
-- sites
-- ===========================================================================
INSERT OR IGNORE INTO sites (slug, display_name, base_url, adapter, enabled, policy_notes) VALUES
  ('v2ex',     'V2EX',     'https://www.v2ex.com',     'v2ex',        1,
   '공개 문서화된 read-only 피드만 사용. 로그인/우회 없음. 요청 간격을 넉넉히 둔다.'),
  ('linuxdo',  'LINUX DO', 'https://linux.do',         'discourse',   1,
   'Discourse 기반. 공개 JSON 엔드포인트만 사용. 카테고리 id/slug 는 probe 로 확인해야 한다.'),
  ('nodeseek', 'NodeSeek', 'https://www.nodeseek.com', 'generic_rss', 0,
   '접근성 미검증. Phase 0 성공 전까지 사이트 자체를 비활성으로 둔다.'),
  ('hostloc',  'HostLoc',  'https://hostloc.com',      'discuz',      0,
   '접근성 미검증. Discuz 계열. Phase 0 성공 전까지 비활성.');

-- ===========================================================================
-- V2EX 채널
--   priority 1 = 20분 / 2 = 40분 / 3 = 60분 / 안전망 = 60분
--   prefilter_threshold 가 낮을수록 AI 로 더 많이 보낸다.
--   feed_url 은 "후보"이며 probe 를 통과해야 실제로 쓰인다.
-- ===========================================================================
INSERT OR IGNORE INTO source_channels
  (site_id, slug, display_name, external_key, feed_url, channel_type, priority,
   poll_interval_minutes, prefilter_threshold, send_to_ai, is_promotional, is_safety_net,
   title_only, enabled, verification_status)
VALUES
  ((SELECT id FROM sites WHERE slug='v2ex'), 'promotions', 'V2EX 优惠信息 (전용 할인)', 'promotions',
   'https://www.v2ex.com/feed/promotions.xml', 'node', 1, 20, 3.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='v2ex'), 'openai', 'V2EX OpenAI', 'openai',
   'https://www.v2ex.com/feed/openai.xml', 'node', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='v2ex'), 'claude', 'V2EX Claude', 'claude',
   'https://www.v2ex.com/feed/claude.xml', 'node', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='v2ex'), 'llm', 'V2EX Local LLM', 'llm',
   'https://www.v2ex.com/feed/llm.xml', 'node', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='v2ex'), 'cursor', 'V2EX Cursor', 'cursor',
   'https://www.v2ex.com/feed/cursor.xml', 'node', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='v2ex'), 'api', 'V2EX API', 'api',
   'https://www.v2ex.com/feed/api.xml', 'node', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='v2ex'), 'cloud', 'V2EX 云计算', 'cloud',
   'https://www.v2ex.com/feed/cloud.xml', 'node', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='v2ex'), 'promotion', 'V2EX 推广 (홍보성)', 'promotion',
   'https://www.v2ex.com/feed/promotion.xml', 'node', 3, 60, 9.0, 1, 1, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='v2ex'), 'latest', 'V2EX 전체 최신 (안전망)', NULL,
   'https://www.v2ex.com/index.xml', 'latest', 3, 60, 10.0, 1, 0, 1, 1, 0, 'unverified');

-- ===========================================================================
-- LINUX DO 채널 (Discourse)
--   external_key 는 카테고리 이름. 실제 숫자 id 와 slug 는 probe 가 /categories.json 에서 찾는다.
--   그래서 feed_url 은 비워 둔다 (추측하지 않는다).
-- ===========================================================================
INSERT OR IGNORE INTO source_channels
  (site_id, slug, display_name, external_key, feed_url, channel_type, priority,
   poll_interval_minutes, prefilter_threshold, send_to_ai, is_promotional, is_safety_net,
   title_only, enabled, verification_status)
VALUES
  ((SELECT id FROM sites WHERE slug='linuxdo'), 'welfare', 'LINUX DO 福利羊毛 (전용 할인)', '福利羊毛',
   NULL, 'category', 1, 20, 3.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='linuxdo'), 'news', 'LINUX DO 前沿快讯', '前沿快讯',
   NULL, 'category', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='linuxdo'), 'resource', 'LINUX DO 资源荟萃', '资源荟萃',
   NULL, 'category', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='linuxdo'), 'develop', 'LINUX DO 开发调优', '开发调优',
   NULL, 'category', 3, 60, 8.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='linuxdo'), 'latest', 'LINUX DO 전체 최신 (안전망)', NULL,
   NULL, 'latest', 3, 60, 10.0, 1, 0, 1, 1, 0, 'unverified');

-- ===========================================================================
-- NodeSeek / HostLoc
--   지침에 따라 Phase 0 성공 없이는 절대 활성화하지 않는다.
--   feed_url 을 추측해 넣지 않고 NULL 로 둔다. 담당 어댑터(generic_rss)는
--   feed_url 이 없으면 probe 도 fetch 도 거부한다.
-- ===========================================================================
INSERT OR IGNORE INTO source_channels
  (site_id, slug, display_name, external_key, feed_url, channel_type, priority,
   poll_interval_minutes, prefilter_threshold, send_to_ai, is_promotional, is_safety_net,
   title_only, enabled, verification_status)
VALUES
  ((SELECT id FROM sites WHERE slug='nodeseek'), 'intel', 'NodeSeek 情报 (전용 할인)', '情报',
   NULL, 'category', 1, 20, 3.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='nodeseek'), 'tech', 'NodeSeek 技术', '技术',
   NULL, 'category', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='nodeseek'), 'dev', 'NodeSeek Dev', 'dev',
   NULL, 'category', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='nodeseek'), 'promotion', 'NodeSeek 推广', '推广',
   NULL, 'category', 3, 60, 9.0, 1, 1, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='nodeseek'), 'daily', 'NodeSeek 日常', '日常',
   NULL, 'category', 3, 60, 9.0, 1, 0, 0, 0, 0, 'unverified'),

  ((SELECT id FROM sites WHERE slug='hostloc'), 'offers', 'HostLoc Offers专区', 'offers',
   NULL, 'category', 1, 20, 3.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='hostloc'), 'us-vps', 'HostLoc 美国VPS综合讨论', 'us-vps',
   NULL, 'category', 2, 40, 6.0, 1, 0, 0, 0, 0, 'unverified'),
  ((SELECT id FROM sites WHERE slug='hostloc'), 'latest', 'HostLoc 전체 최신 (안전망)', NULL,
   NULL, 'latest', 3, 60, 10.0, 1, 0, 1, 1, 0, 'unverified');
