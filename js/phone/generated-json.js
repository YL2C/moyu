export const formatError = detail => Object.assign(new Error('模型返回格式异常' + (detail ? '：' + detail : '')), { code: 'phone_format' });

export function generatedJSON(value, { maxLength = 120_000 } = {}) {
  if (typeof value !== 'string' || value.length > maxLength) throw formatError('缺少可用的 JSON');
  const source = value.trim();
  try { return JSON.parse(source); } catch {}
  const fenced = source.match(/\x60{3}\s*(?:json\s*)?([\s\S]*?)\x60{3}/i);
  if (fenced) {
    try { return JSON.parse(fenced[1]); }
    catch { throw formatError('代码块内的 JSON 无法解析'); }
  }
  const start = source.search(/[\[{]/);
  if (start < 0) throw formatError('缺少 JSON 对象或数组');
  const stack = [];
  let quoted = false;
  let escaped = false;
  // Do not salvage children of a malformed batch.
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '[' || char === '{') stack.push(char);
    else if (char === ']' || char === '}') {
      if (stack.pop() !== (char === ']' ? '[' : '{')) throw formatError('JSON 括号不匹配');
      if (!stack.length) {
        try { return JSON.parse(source.slice(start, i + 1)); }
        catch { throw formatError('JSON 内容无法解析'); }
      }
    }
  }
  throw formatError('JSON 内容未完整返回');
}
