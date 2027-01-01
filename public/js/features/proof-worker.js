'use strict';
// Dictionaries stay in this worker. Lookup never sends text across the network.
const dictionaries = new Map();

function buildSuggest(alphabet, root, data) {
  // One header byte, then pairs of letter index and variable-length child offset.
  function next(node, letter) {
    let edges = data[node] >> 1;
    let pos = node + 1;
    while (edges--) {
      const code = data[pos++];
      let value = 0, shift = 0, b;
      do {
        b = data[pos++];
        value |= (b & 127) << shift;
        shift += 7;
      } while (b & 128);
      if (alphabet[code] === letter) return value;
    }
    return -1;
  }
  function accepts(node, word, from) {
    for (let i = from; i < word.length; i++) {
      node = next(node, word[i]);
      if (node < 0) return false;
    }
    return Boolean(data[node] & 1);
  }
  return function suggest(word) {
    if (accepts(root, word, 0)) return [];
    const options = new Set();
    // Search one transposition, deletion, replacement or insertion away.
    let node = root;
    for (let i = 0; i <= word.length && node >= 0; i++) {
      const before = word.slice(0, i);
      if (i < word.length && accepts(node, word, i + 1)) options.add(before + word.slice(i + 1));
      if (i + 1 < word.length) {
        const swapped = word[i + 1] + word[i] + word.slice(i + 2);
        if (accepts(node, swapped, 0)) options.add(before + swapped);
      }
      for (const c of alphabet) {
        const child = next(node, c);
        if (child < 0) continue;
        if (i < word.length && accepts(child, word, i + 1)) options.add(before + c + word.slice(i + 1));
        if (accepts(child, word, i)) options.add(before + c + word.slice(i));
      }
      node = next(node, word[i]);
    }
    return [...options].slice(0, 3);
  };
}

self.installProofDictionary = (language, alphabet, root, packed, encoding) => {
  const decodeRaw = () => Uint8Array.from(atob(packed), c => c.charCodeAt(0));
  if (encoding !== 'deflate-raw') {
    dictionaries.set(language, buildSuggest(alphabet, root, decodeRaw()));
    return;
  }
  const pending = (async () => {
    try {
      const stream = new Blob([decodeRaw()]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const data = new Uint8Array(await new Response(stream).arrayBuffer());
      const suggest = buildSuggest(alphabet, root, data);
      dictionaries.set(language, suggest);
      return suggest;
    } catch {
      const noop = () => [];
      dictionaries.set(language, noop);
      return noop;
    }
  })();
  dictionaries.set(language, pending);
};

self.onmessage = async ({ data: { id, words } }) => {
  const results = [];
  for (const word of words) {
    const lang = /[ա-ֆև]/.test(word) ? 'hy' : /[а-яё]/.test(word) ? 'ru' : 'en';
    if (!dictionaries.has(lang)) {
      try { importScripts('/proof-' + lang + '.js' + self.location.search); }
      catch { dictionaries.set(lang, () => []); }
    }
    const entry = dictionaries.get(lang);
    const suggest = typeof entry === 'function' ? entry : await entry;
    const choices = suggest(word);
    if (choices.length) results.push([word, choices]);
  }
  self.postMessage({ id, results });
};
