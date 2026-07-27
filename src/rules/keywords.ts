/**
 * 다국어 키워드 사전.
 *
 * 그룹을 나누는 이유: "AI/클라우드 신호"와 "무료/할인 신호"가 함께 있을 때만
 * 관련 게시판의 글을 AI 로 보내기 위해서다. (지침 6장의 조합 규칙)
 */

export type SignalGroup = "benefit" | "product" | "urgency" | "negative";

export interface KeywordRule {
  /** 소문자·정규화된 형태로 적는다. */
  term: string;
  group: SignalGroup;
  weight: number;
  label: string;
}

/** 무료/증정/할인/크레딧 — "혜택" 신호 */
const BENEFIT: KeywordRule[] = [
  // 무료 / 증정
  { term: "免费", group: "benefit", weight: 3, label: "무료(免费)" },
  { term: "白嫖", group: "benefit", weight: 3.5, label: "공짜(白嫖)" },
  { term: "羊毛", group: "benefit", weight: 3.5, label: "혜택털기(羊毛)" },
  { term: "薅羊毛", group: "benefit", weight: 3.5, label: "혜택털기(薅羊毛)" },
  { term: "赠送", group: "benefit", weight: 3, label: "증정(赠送)" },
  { term: "免单", group: "benefit", weight: 3, label: "무료(免单)" },
  { term: "free", group: "benefit", weight: 2.5, label: "free" },
  { term: "giveaway", group: "benefit", weight: 3, label: "giveaway" },
  { term: "무료", group: "benefit", weight: 3, label: "무료" },

  // 할인 / 프로모션
  { term: "优惠", group: "benefit", weight: 2.5, label: "할인(优惠)" },
  { term: "折扣", group: "benefit", weight: 2.5, label: "할인(折扣)" },
  { term: "促销", group: "benefit", weight: 2.5, label: "프로모션(促销)" },
  { term: "特价", group: "benefit", weight: 2.5, label: "특가(特价)" },
  { term: "优惠券", group: "benefit", weight: 3, label: "쿠폰(优惠券)" },
  { term: "coupon", group: "benefit", weight: 2.5, label: "coupon" },
  { term: "discount", group: "benefit", weight: 2.5, label: "discount" },
  { term: "promo", group: "benefit", weight: 2, label: "promo" },
  { term: "할인", group: "benefit", weight: 2.5, label: "할인" },
  { term: "쿠폰", group: "benefit", weight: 2.5, label: "쿠폰" },

  // 크레딧 / API 사용량
  { term: "额度", group: "benefit", weight: 3, label: "사용량(额度)" },
  { term: "credits", group: "benefit", weight: 3, label: "credits" },
  { term: "credit", group: "benefit", weight: 2, label: "credit" },
  { term: "试用", group: "benefit", weight: 2.5, label: "체험(试用)" },
  { term: "trial", group: "benefit", weight: 2, label: "trial" },
  { term: "크레딧", group: "benefit", weight: 3, label: "크레딧" },

  // 가격 오류
  { term: "bug价", group: "benefit", weight: 4, label: "가격오류(bug价)" },
  { term: "bug price", group: "benefit", weight: 4, label: "price bug" },
  { term: "price bug", group: "benefit", weight: 4, label: "price bug" },
  { term: "标错", group: "benefit", weight: 3.5, label: "가격표기오류(标错)" },
];

/** AI 제품 / 클라우드 — "대상" 신호 */
const PRODUCT: KeywordRule[] = [
  { term: "openai", group: "product", weight: 3, label: "OpenAI" },
  { term: "chatgpt", group: "product", weight: 3, label: "ChatGPT" },
  { term: "claude", group: "product", weight: 3, label: "Claude" },
  { term: "anthropic", group: "product", weight: 3, label: "Anthropic" },
  { term: "gemini", group: "product", weight: 3, label: "Gemini" },
  { term: "qwen", group: "product", weight: 2.5, label: "Qwen" },
  { term: "通义", group: "product", weight: 2.5, label: "통이(通义)" },
  { term: "deepseek", group: "product", weight: 2.5, label: "DeepSeek" },
  { term: "cursor", group: "product", weight: 2.5, label: "Cursor" },
  { term: "copilot", group: "product", weight: 2.5, label: "Copilot" },
  { term: "midjourney", group: "product", weight: 2.5, label: "Midjourney" },
  { term: "大模型", group: "product", weight: 2.5, label: "대형모델(大模型)" },
  { term: "llm", group: "product", weight: 2, label: "LLM" },
  { term: "gpu", group: "product", weight: 1.5, label: "GPU" },

  { term: "api", group: "product", weight: 1.5, label: "API" },
  { term: "token", group: "product", weight: 1.5, label: "token" },
  { term: "tokens", group: "product", weight: 1.5, label: "tokens" },
  { term: "api key", group: "product", weight: 2, label: "API key" },

  { term: "vps", group: "product", weight: 2, label: "VPS" },
  { term: "云服务器", group: "product", weight: 2, label: "클라우드서버(云服务器)" },
  { term: "云计算", group: "product", weight: 2, label: "클라우드(云计算)" },
  { term: "cloudflare", group: "product", weight: 2, label: "Cloudflare" },
  { term: "aws", group: "product", weight: 2, label: "AWS" },
  { term: "azure", group: "product", weight: 2, label: "Azure" },
  { term: "gcp", group: "product", weight: 2, label: "GCP" },
  { term: "oracle cloud", group: "product", weight: 2, label: "Oracle Cloud" },
  { term: "서버", group: "product", weight: 1, label: "서버" },
];

/** 긴급성 — 점수를 조금 올리는 보조 신호 */
const URGENCY: KeywordRule[] = [
  { term: "限时", group: "urgency", weight: 1.5, label: "한정시간(限时)" },
  { term: "截止", group: "urgency", weight: 1.5, label: "마감(截止)" },
  { term: "今天", group: "urgency", weight: 1, label: "오늘(今天)" },
  { term: "最后", group: "urgency", weight: 1, label: "마지막(最后)" },
  { term: "即将结束", group: "urgency", weight: 1.5, label: "곧 종료" },
  { term: "ends", group: "urgency", weight: 1, label: "ends" },
  { term: "today", group: "urgency", weight: 1, label: "today" },
  { term: "limited time", group: "urgency", weight: 1.5, label: "limited time" },
  { term: "마감", group: "urgency", weight: 1.5, label: "마감" },
];

/**
 * 부정·위험 신호. 점수를 깎는다.
 * 계정 거래, 크랙, 우회 결제처럼 정책상 다루면 안 되는 글을 걸러내는 것이 주 목적이다.
 */
const NEGATIVE: KeywordRule[] = [
  { term: "代充", group: "negative", weight: -6, label: "대리충전(代充)" },
  { term: "代付", group: "negative", weight: -6, label: "대리결제(代付)" },
  { term: "合租", group: "negative", weight: -5, label: "계정공유(合租)" },
  { term: "共享账号", group: "negative", weight: -6, label: "공유계정(共享账号)" },
  { term: "账号出售", group: "negative", weight: -7, label: "계정판매(账号出售)" },
  { term: "出售账号", group: "negative", weight: -7, label: "계정판매(出售账号)" },
  { term: "破解", group: "negative", weight: -7, label: "크랙(破解)" },
  { term: "crack", group: "negative", weight: -6, label: "crack" },
  { term: "盗版", group: "negative", weight: -7, label: "불법복제(盗版)" },
  { term: "白卡", group: "negative", weight: -5, label: "불법카드(白卡)" },
  { term: "洗钱", group: "negative", weight: -9, label: "자금세탁(洗钱)" },
  { term: "跑路", group: "negative", weight: -3, label: "먹튀(跑路)" },
  { term: "邀请码", group: "negative", weight: -1.5, label: "초대코드(邀请码)" },
  { term: "referral", group: "negative", weight: -1.5, label: "referral" },
  { term: "推荐码", group: "negative", weight: -1.5, label: "추천코드(推荐码)" },

  // API 중계 판매 / 계정 공동구매.
  // 실제 V2EX 优惠信息 게시판을 수집해 보니 통과 글의 대부분이 이 유형이었다.
  // "혜택"처럼 보이지만 판매자 홍보이고 검증 가능한 조건이 없으므로 강하게 막는다.
  // (-5 이하면 점수와 무관하게 차단된다)
  { term: "中转站", group: "negative", weight: -5, label: "API중계판매(中转站)" },
  { term: "中转", group: "negative", weight: -3, label: "중계(中转)" },
  { term: "拼车", group: "negative", weight: -6, label: "계정공동구매(拼车)" },
  { term: "发车", group: "negative", weight: -5, label: "계정공동구매 모집(发车)" },
  { term: "车位", group: "negative", weight: -5, label: "계정공유자리(车位)" },
  { term: "车队", group: "negative", weight: -5, label: "계정공유팀(车队)" },
  { term: "号池", group: "negative", weight: -6, label: "계정풀(号池)" },
  { term: "折扣站", group: "negative", weight: -5, label: "할인판매사이트(折扣站)" },
  { term: "站长", group: "negative", weight: -3, label: "사이트운영자홍보(站长)" },
  { term: "充值", group: "negative", weight: -2, label: "충전(充值)" },
  // 판매자 가격 광고 문구. 차단하지는 않고 점수만 낮춰 AI 가 최종 판단하게 한다.
  { term: "低至", group: "negative", weight: -2.5, label: "최저가광고(低至)" },

  // 실질 혜택이 없는 글 유형
  { term: "求助", group: "negative", weight: -2.5, label: "질문(求助)" },
  { term: "请教", group: "negative", weight: -2.5, label: "질문(请教)" },
  { term: "怎么办", group: "negative", weight: -2, label: "질문(怎么办)" },
  { term: "如何解决", group: "negative", weight: -2, label: "질문(如何解决)" },
  { term: "使用体验", group: "negative", weight: -2, label: "후기(使用体验)" },
  { term: "测评", group: "negative", weight: -1.5, label: "리뷰(测评)" },
  { term: "招聘", group: "negative", weight: -4, label: "구인(招聘)" },
  { term: "出租", group: "negative", weight: -3, label: "임대(出租)" },

  // 프록시·IP 판매.
  // 이 봇의 대상은 AI·클라우드 혜택이다. 프록시 트래픽 증정은 형태가
  // "무료 크레딧" 과 비슷해 규칙만으로는 통과하므로 여기서 막는다.
  // (실제로 Proxy001 CDK 증정, 9HTTP 주거용 프록시 할인이 알림으로 나갔다)
  { term: "住宅ip", group: "negative", weight: -5, label: "주거용IP판매(住宅IP)" },
  { term: "动态住宅", group: "negative", weight: -5, label: "유동주거용IP(动态住宅)" },
  { term: "家庭ip", group: "negative", weight: -5, label: "가정용IP판매(家庭IP)" },
  { term: "静态住宅", group: "negative", weight: -5, label: "고정주거용IP(静态住宅)" },
  { term: "isp代理", group: "negative", weight: -5, label: "ISP프록시(ISP代理)" },
  { term: "http代理", group: "negative", weight: -5, label: "HTTP프록시(HTTP代理)" },
  { term: "socks5", group: "negative", weight: -4, label: "SOCKS5프록시" },
  { term: "机房ip", group: "negative", weight: -4, label: "데이터센터IP(机房IP)" },
  { term: "ip池", group: "negative", weight: -5, label: "IP풀(IP池)" },
  { term: "residential proxy", group: "negative", weight: -5, label: "residential proxy" },
  { term: "住宅代理", group: "negative", weight: -5, label: "주거용프록시(住宅代理)" },

  // 금융·증권.
  // 계좌 개설 수수료 할인 등은 "할인" 신호가 강하지만 AI·클라우드와 무관하다.
  // (실제로 万一免五 증권 계좌 개설 광고가 알림으로 나갔다)
  { term: "两融", group: "negative", weight: -6, label: "신용융자(两融)" },
  { term: "开户", group: "negative", weight: -6, label: "계좌개설(开户)" },
  { term: "券商", group: "negative", weight: -6, label: "증권사(券商)" },
  { term: "佣金", group: "negative", weight: -5, label: "거래수수료(佣金)" },
  { term: "万一免五", group: "negative", weight: -7, label: "증권수수료광고(万一免五)" },
  { term: "股票", group: "negative", weight: -5, label: "주식(股票)" },
  { term: "期货", group: "negative", weight: -5, label: "선물(期货)" },
  { term: "炒股", group: "negative", weight: -6, label: "주식투자(炒股)" },
  { term: "理财", group: "negative", weight: -4, label: "재테크(理财)" },
  { term: "信用卡", group: "negative", weight: -4, label: "신용카드(信用卡)" },
  { term: "返现", group: "negative", weight: -2, label: "캐시백(返现)" },
];

export const KEYWORDS: KeywordRule[] = [...BENEFIT, ...PRODUCT, ...URGENCY, ...NEGATIVE];

export function keywordsByGroup(group: SignalGroup): KeywordRule[] {
  return KEYWORDS.filter((rule) => rule.group === group);
}
