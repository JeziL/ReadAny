const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function parseChineseNumber(input: string): number | null {
  const raw = input.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (!/[十百千万]/u.test(raw)) {
    const digits = Array.from(raw, (char) => CHINESE_DIGITS[char]);
    return digits.some((digit) => digit === undefined) ? null : Number(digits.join(""));
  }
  if (/\d/.test(raw)) return null;

  let result = 0;
  let section = 0;
  let number = 0;
  const unitMap: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

  for (const char of raw) {
    if (char === "万") {
      section = section + number || 1;
      result += section * 10000;
      section = 0;
      number = 0;
      continue;
    }

    const unit = unitMap[char];
    if (unit) {
      section += (number || 1) * unit;
      number = 0;
      continue;
    }

    if (char in CHINESE_DIGITS) {
      number = CHINESE_DIGITS[char]!;
    }
  }

  return result + section + number;
}

// Only normalize explicit labels in a tool argument or a scoped TOC title.
// Never interpret a reader's question or infer a chapter number from spine order.
export function normalizeHeading(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(
      /(?:第\s*)?([零〇一二两三四五六七八九十百千万\d]{1,10})\s*([章卷节回讲篇话])/gu,
      (label, digits, unit) => {
        const number = parseChineseNumber(digits);
        return number === null ? label : "第" + number + unit;
      },
    );
}
