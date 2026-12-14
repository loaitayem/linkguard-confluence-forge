// Minimal YAML reader for the subset a Forge manifest uses: block maps, block
// lists, scalars and inline [a, b] lists. Test-only, zero dependencies.

function scalar(raw) {
  const s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) return s.slice(1, -1).split(',').map((x) => scalar(x)).filter((x) => x !== '');
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  return s;
}

export function parseYaml(text) {
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim() !== '' && !l.trim().startsWith('#'))
    .map((l) => ({ indent: l.length - l.trimStart().length, text: l.trim() }));
  let i = 0;

  const splitKey = (text) => {
    const at = text.indexOf(': ');
    if (at !== -1) return [text.slice(0, at), text.slice(at + 2)];
    if (text.endsWith(':')) return [text.slice(0, -1), ''];
    throw new Error(`Cannot parse line: ${text}`);
  };

  function parseBlock(indent) {
    return lines[i].text.startsWith('- ') ? parseList(indent) : parseMap(indent);
  }

  function parseMap(indent) {
    const obj = {};
    while (i < lines.length && lines[i].indent === indent && !lines[i].text.startsWith('- ')) {
      const [key, val] = splitKey(lines[i].text);
      i++;
      if (val !== '') { obj[key] = scalar(val); continue; }
      if (i < lines.length && (lines[i].indent > indent || (lines[i].indent === indent && lines[i].text.startsWith('- ')))) {
        obj[key] = parseBlock(lines[i].indent);
      } else obj[key] = null;
    }
    return obj;
  }

  function parseList(indent) {
    const arr = [];
    while (i < lines.length && lines[i].indent === indent && lines[i].text.startsWith('- ')) {
      const rest = lines[i].text.slice(2);
      if (!rest.startsWith('[') && (rest.includes(': ') || rest.endsWith(':'))) {
        lines[i] = { indent: indent + 2, text: rest };
        arr.push(parseMap(indent + 2));
      } else { arr.push(scalar(rest)); i++; }
    }
    return arr;
  }

  return lines.length ? parseBlock(lines[0].indent) : {};
}
