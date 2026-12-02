// This pure reader is also embedded in the browser's sale-row expression.
function readOccupancyClaims(labels) {
  const allowed = new Set();
  const denied = new Set();
  const negativePrefix =
    /(?:不支持|不允许|不接受|不接待|不适合|不能|不可|无法|禁止|谢绝|不得|不保证)\s*(?:安排\s*|容纳\s*)?[:：]?\s*$/;
  const claims =
    /最多\s*(?:可容纳\s*)?([1-9]\d*)\s*位(?:成人|客人|宾客)?(?=\s|$|[，,。；;、])|([1-9]\d*)\s*(?:人|位成人|位客人|位宾客)\s*(不能|不可|不得|无法|禁止)?\s*入住/g;
  for (const label of labels) {
    if (typeof label !== 'string') continue;
    for (const match of label.matchAll(claims)) {
      const value = Number(match[1] || match[2]);
      const prefix = label.slice(0, match.index);
      if (
        /(?:是否|能否)\s*(?:支持|允许|可以|安排)?\s*$/.test(prefix) ||
        /^\s*[？?]/.test(label.slice(match.index + match[0].length))
      )
        continue;
      const negative = match[3] || negativePrefix.test(prefix);
      (negative ? denied : allowed).add(value);
    }
    // The occupancy verb can be shared, e.g. “3人入住且不支持2人”.
    for (const match of label.matchAll(
      /(?:不支持|不允许|不接待|不接受)\s*([1-9]\d*)\s*(?:人|位成人|位客人|位宾客)(?=$|[，,。；;、])/g
    )) {
      denied.add(Number(match[1]));
    }
  }
  return { allowed: [...allowed], denied: [...denied] };
}

module.exports = { readOccupancyClaims };
