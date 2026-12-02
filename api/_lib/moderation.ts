export interface CallsignValidationSuccess {
  ok: true;
  value: string;
}

export interface CallsignValidationFailure {
  ok: false;
  code: 'invalid_chars' | 'injection' | 'spam_link' | 'profanity' | 'too_long';
  reason: string;
}

export type CallsignValidationResult =
  | CallsignValidationSuccess
  | CallsignValidationFailure;

const DEFAULT_CALLSIGN = 'ACE-PILOT';
const MAX_CALLSIGN_LENGTH = 16;

// Zero-width, format, soft-hyphen, and non-printable ASCII/C1 control characters
const STRIP_INVISIBLE_RE =
  /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2060-\u206F\uFEFF\u00AD\u034F\u061C]/g;

// Bidi override / isolate controls often used for spoofing extensions or text order
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069]/;

// Excessive combining marks (Zalgo text distortion)
const ZALGO_RE = /(?:\p{M}){2,}/u;

// Characters strictly allowed in public leaderboard callsigns (after NFKC)
const CALLSIGN_WHITELIST_RE =
  /^[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7afA-Za-z0-9 _·.\-!]+$/u;
const HAS_ALNUM_OR_CJK_RE =
  /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7afA-Za-z0-9]/u;

// Client-side precheck quick pattern (matches script/SQL/template characters)
export const CLIENT_DANGEROUS_CHARS_RE = /[<>"'`\\;{}]/;

const INJECTION_PATTERNS: readonly RegExp[] = [
  /[<>"'`\\;{}]/,
  /\$\(|\$\{/,
  /(?:javascript|vbscript|data):/i,
  /\bon[a-z]+\s*=/i,
  /\b(?:union\s+select|drop\s+table|insert\s+into|delete\s+from|select\s+.+\s+from)\b/i,
  /(?:^|\s)--(?:\s|$)|\/\*|\*\//,
];

const SPAM_LINK_PATTERNS: readonly RegExp[] = [
  /https?:\/\//i,
  /\bwww\./i,
  /[a-z0-9\u4e00-\u9fff-]\.(?:com|cn|net|org|xyz|top|vip|cc|io|me|gg|tv)(?:$|[^a-z0-9])/i,
  /\bt\.me\b/i,
  /\b(?:discord|telegram)\b/i,
  /(?:vx|wx)\s*:/i,
];

const SPAM_ZH_KEYWORDS: readonly string[] = [
  '微信',
  '微信号',
  '加v',
  'qq群',
  '代刷',
  '外挂',
  '卖挂',
  '菠菜',
  '博彩',
  '棋牌',
  '裸聊',
  '约炮',
  '色情',
  '刷单',
];

const ZH_BLOCK_SUBSTRINGS: readonly string[] = [
  '大屌',
  '屌',
  '鸡巴',
  '几把',
  '阴茎',
  '阴道',
  '骚逼',
  '臭逼',
  '妈逼',
  '傻逼',
  '煞笔',
  '沙比',
  '草泥马',
  '操你',
  '草你',
  '肏你',
  '干你娘',
  '狗日',
  '婊子',
  '贱人',
  '死全家',
  '你妈死',
  '妈了个逼',
  '去你妈',
  '屄',
  '淫',
  '黄片',
  '强奸',
  '轮奸',
  '乱伦',
  '习近平',
  '毛泽东',
  '邓小平',
  '江泽民',
  '胡锦涛',
  '温家宝',
  '李克强',
  '法轮功',
  '李洪志',
  '天安门',
  '六四',
  '8964',
  '台独',
  '港独',
  '藏独',
  '疆独',
  '共匪',
  '反共',
  '支那',
  '屠支',
  '纳粹',
  '希特勒',
  '恐怖分子',
  '官方客服',
  '系统管理员',
];

const PINYIN_BLOCK_TOKENS: ReadonlySet<string> = new Set([
  'sb',
  'jb',
  'mb',
  'tmd',
  'cnm',
  'nmsl',
  'nmb',
  'mlgb',
  'rnm',
  'nmd',
  'wcnm',
  'qnm',
]);

const EN_BLOCK_SUBSTRINGS: readonly string[] = [
  'fuck',
  'fuk',
  'fck',
  'shit',
  'bitch',
  'cunt',
  'pussy',
  'whore',
  'bastard',
  'asshole',
  'nigger',
  'nigga',
  'faggot',
  'retard',
  'chink',
  'kike',
  'nazi',
  'hitler',
  'rapist',
  'porn',
  'hentai',
  'onlyfans',
  'blowjob',
  'dildo',
  'penis',
  'vagina',
  'cumshot',
  'pedophile',
  'terrorist',
  'jihad',
  'dickhead',
  'cocksucker',
  'dumbass',
  'jackass',
  'dipshit',
];

const EN_BLOCK_TOKENS: ReadonlySet<string> = new Set([
  'dick',
  'cock',
  'slut',
  'fag',
  'gook',
  'spic',
  'cum',
  'sex',
  'ass',
  'wtf',
  'stfu',
  'kys',
  'rape',
  'admin',
  'system',
  'official',
  'moderator',
]);

function normalizeLeetspeak(raw: string): string {
  return raw
    .replace(/0/g, 'o')
    .replace(/1/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/@/g, 'a')
    .replace(/\$/g, 's');
}

function hasSpamOrLink(lower: string, compactLower: string): boolean {
  for (const re of SPAM_LINK_PATTERNS) {
    if (re.test(lower)) return true;
  }
  for (const kw of SPAM_ZH_KEYWORDS) {
    if (lower.includes(kw) || compactLower.includes(kw)) return true;
  }
  return false;
}

function hasProfanity(lower: string, compactLower: string): boolean {
  for (const word of ZH_BLOCK_SUBSTRINGS) {
    if (lower.includes(word) || compactLower.includes(word)) return true;
  }

  const hasLatinLetter = /[a-z]/i.test(lower);
  const deLeetedLower = normalizeLeetspeak(lower);
  const deLeetedCompact = deLeetedLower.replace(/[\s._\-!]+/g, '');
  const deLeetedAlphaOnly = deLeetedCompact.replace(/[0-9]/g, '');

  for (const word of EN_BLOCK_SUBSTRINGS) {
    if (deLeetedLower.includes(word) || deLeetedCompact.includes(word)) {
      return true;
    }
  }

  // Whole-compressed check catches obfuscations like "F U C K" -> already above,
  // and "d.i.c.k" / "c n m" / "s b" / "sb666" without falsely flagging pure-numeric tags like "455"
  if (
    hasLatinLetter &&
    (PINYIN_BLOCK_TOKENS.has(deLeetedAlphaOnly) || EN_BLOCK_TOKENS.has(deLeetedAlphaOnly))
  ) {
    return true;
  }

  // Split by delimiters to check individual tokens against short Pinyin/English wordlists
  const rawTokens = lower.split(/[\s._\-!]+/).filter(Boolean);
  for (const tok of rawTokens) {
    if (PINYIN_BLOCK_TOKENS.has(tok) || EN_BLOCK_TOKENS.has(tok)) {
      return true;
    }
    if (/[a-z]/i.test(tok)) {
      const deLeetedTok = normalizeLeetspeak(tok);
      if (PINYIN_BLOCK_TOKENS.has(deLeetedTok) || EN_BLOCK_TOKENS.has(deLeetedTok)) {
        return true;
      }
      // Check alpha prefix/body when trailing numbers are attached (e.g. "sb666" or "dick99")
      const alphaParts = tok.match(/[a-z]+/g);
      if (alphaParts) {
        for (const part of alphaParts) {
          if (PINYIN_BLOCK_TOKENS.has(part) || EN_BLOCK_TOKENS.has(part)) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

export function validateAndCleanCallsign(raw: unknown): CallsignValidationResult {
  if (typeof raw !== 'string') {
    return { ok: true, value: DEFAULT_CALLSIGN };
  }

  const rawSlice = raw.slice(0, 256);
  if (BIDI_CONTROL_RE.test(rawSlice) || ZALGO_RE.test(rawSlice)) {
    return {
      ok: false,
      code: 'invalid_chars',
      reason: '代号包含非法排版或异常修饰字符，请修改后重试',
    };
  }

  const stripped = rawSlice
    .replace(STRIP_INVISIBLE_RE, '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim();

  if (!stripped) {
    if (rawSlice.trim().length > 0) {
      return {
        ok: false,
        code: 'invalid_chars',
        reason: '代号仅包含无效控制字符，请重新输入',
      };
    }
    return { ok: true, value: DEFAULT_CALLSIGN };
  }

  for (const re of INJECTION_PATTERNS) {
    if (re.test(stripped)) {
      return {
        ok: false,
        code: 'injection',
        reason: '代号包含非法脚本或注入字符，请修改后重试',
      };
    }
  }

  const lower = stripped.toLowerCase();
  const compactLower = lower.replace(/[\s._\-!]+/g, '');

  if (hasSpamOrLink(lower, compactLower)) {
    return {
      ok: false,
      code: 'spam_link',
      reason: '代号不可包含网址、联系方式或推广信息',
    };
  }

  if (hasProfanity(lower, compactLower)) {
    return {
      ok: false,
      code: 'profanity',
      reason: '代号包含违禁或敏感词汇，请修改后重试',
    };
  }

  if (stripped.length > MAX_CALLSIGN_LENGTH) {
    return {
      ok: false,
      code: 'too_long',
      reason: '机师代号最多支持 16 个字符',
    };
  }

  if (!CALLSIGN_WHITELIST_RE.test(stripped) || !HAS_ALNUM_OR_CJK_RE.test(stripped)) {
    return {
      ok: false,
      code: 'invalid_chars',
      reason: '代号仅支持中/日/韩/英文、数字及 _ - · . !',
    };
  }

  return { ok: true, value: stripped };
}

export function maskCallsignIfUnsafe(raw: unknown): string {
  const res = validateAndCleanCallsign(raw);
  return res.ok ? res.value : 'PILOT-***';
}
