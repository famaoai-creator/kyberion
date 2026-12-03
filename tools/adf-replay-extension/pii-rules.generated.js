// GENERATED FROM knowledge/product/governance/knowledge-sync-rules.json.
// Run pnpm generate:pii-rules after changing the governed source.
globalThis.__kyberionPiiScrub = (value) => {
  let text = String(value ?? '');
  const validators = {
    luhn: (candidate) => {
      const digits = String(candidate || '').replace(/\D/g, '');
      if (digits.length < 13 || digits.length > 19) return false;
      if (digits.charAt(0) < '2' || digits.charAt(0) > '6') return false;
      let sum = 0;
      let double = false;
      for (let i = digits.length - 1; i >= 0; i -= 1) {
        let value = digits.charCodeAt(i) - 48;
        if (double) {
          value *= 2;
          if (value > 9) value -= 9;
        }
        sum += value;
        double = !double;
      }
      return sum % 10 === 0;
    },
    jp_mynumber: (candidate) => {
      const digits = String(candidate || '').replace(/\D/g, '');
      if (digits.length !== 12) return false;
      let sum = 0;
      for (let n = 1; n <= 11; n += 1) {
        const p = digits.charCodeAt(11 - n) - 48;
        const q = n <= 6 ? n + 1 : n - 5;
        sum += p * q;
      }
      const remainder = sum % 11;
      const check = remainder <= 1 ? 0 : 11 - remainder;
      return check === digits.charCodeAt(11) - 48;
    },
  };
  const rules = [
    { id: "API_KEY", pattern: new RegExp("AIza[0-9A-Za-z-_]{35}", 'gu'), replacement: "[REDACTED:API_KEY]" },
    { id: "CREDIT_CARD", pattern: new RegExp("(?<![0-9A-Fa-f.])(?:\\d[ -]?){12,18}\\d(?![0-9A-Fa-f-])", 'gu'), replacement: "[REDACTED:CREDIT_CARD]", validator: "luhn" },
    { id: "EMAIL_ADDRESS", pattern: new RegExp("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}", 'gu'), replacement: "[REDACTED:EMAIL_ADDRESS]" },
    { id: "GENERIC_SECRET", pattern: new RegExp("secret[:=]\\s*['\"][0-9A-Za-z-_]{16,}['\"]", 'gu'), replacement: "[REDACTED:GENERIC_SECRET]" },
    { id: "JP_BANK_ACCOUNT", pattern: new RegExp("(?:口座番号|口座|支店|普通|当座)\\D{0,10}\\d{7}(?!\\d)", 'gu'), replacement: "[REDACTED:JP_BANK_ACCOUNT]" },
    { id: "JP_MY_NUMBER", pattern: new RegExp("(?<![0-9A-Fa-f])\\d{4}[- ]?\\d{4}[- ]?\\d{4}(?![0-9A-Fa-f])", 'gu'), replacement: "[REDACTED:JP_MY_NUMBER]", validator: "jp_mynumber" },
    { id: "JP_PHONE_NUMBER", pattern: new RegExp("(?<![\\d-])0\\d{1,4}-\\d{1,4}-\\d{4}(?![\\d-])", 'gu'), replacement: "[REDACTED:JP_PHONE_NUMBER]" },
    { id: "JP_POSTAL_ADDRESS", pattern: new RegExp("〒\\s*\\d{3}-?\\d{4}", 'gu'), replacement: "[REDACTED:JP_POSTAL_ADDRESS]" },
    { id: "OAUTH_SECRET", pattern: new RegExp("[0-9A-Za-z-_]{24,32}\\.apps\\.googleusercontent\\.com", 'gu'), replacement: "[REDACTED:OAUTH_SECRET]" },
    { id: "PRIVATE_KEY", pattern: new RegExp("-----BEGIN PRIVATE KEY-----", 'gu'), replacement: "[REDACTED:PRIVATE_KEY]" },
  ];
  for (const rule of rules) {
    const check = rule.validator ? validators[rule.validator] : null;
    const replacement = check ? (match) => (check(match) ? rule.replacement : match) : rule.replacement;
    try { text = text.replace(rule.pattern, replacement); } catch { return '[REDACTED:pii-rule-error]'; }
  }
  return text;
};
