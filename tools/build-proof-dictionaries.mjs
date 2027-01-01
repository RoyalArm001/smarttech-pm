// Optional offline generator. Run with a scratch directory containing cspell-trie-lib@10.7.0
// and the unpacked npm packages in SOURCES below. Flatten the package files into each
// named directory. Use hunspell-reader@10.7.0 words dictionary-XX/index.dic -o XX.words
// for en and ru. Neither npm nor any dictionary engine is needed in the running app.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

const base = path.resolve(process.argv[2]);
const SOURCES = {
  hy: ['@cspell/dict-hy@1.1.2', 'dict-hy/LICENSE', 'աբգդեզէըթժիլխծկհձղճմյնշոչպջռսվտրցւփքօֆև'],
  en: ['dictionary-en@4.0.0', 'dictionary-en/license', 'abcdefghijklmnopqrstuvwxyz'],
  ru: ['dictionary-ru@3.0.0', 'dictionary-ru/license', 'абвгдеёжзийклмнопрстуфхцчшщъыьэюя'],
};
for (const [language, [source, license, alphabet]] of Object.entries(SOURCES)) {
  // Each node is one header (edge count and word-end flag) and sorted
  // (letter, child byte offset) edges. Identical suffixes share a node.
  const nodes = new Map();
  const bytes = [];
  function store(end, children) {
    const key = Number(end) + ':' + children.join(',');
    if (nodes.has(key)) return nodes.get(key);
    const offset = bytes.length;
    nodes.set(key, offset);
    bytes.push(children.length + Number(end));
    for (let i = 0; i < children.length; i += 2) {
      bytes.push(children[i]);
      let child = children[i + 1];
      while (child >= 128) { bytes.push(128 | (child & 127)); child >>>= 7; }
      bytes.push(child);
    }
    return offset;
  }
  let root;
  if (language === 'hy') {
    const { decodeTrie } = await import(pathToFileURL(path.join(base, 'node_modules/cspell-trie-lib/dist/index.js')));
    const trie = decodeTrie(fs.readFileSync(path.join(base, 'dict-hy/hy.trie'), 'utf8'));
    const seen = new Map();
    function visit(node) {
      if (seen.has(node.id)) return seen.get(node.id);
      const edges = [];
      for (const letter of node.keys().sort()) {
        const code = alphabet.indexOf(letter);
        if (code !== -1) edges.push(code, visit(node.get(letter)));
      }
      const result = store(node.eow, edges);
      seen.set(node.id, result);
      return result;
    }
    root = visit(trie.root);
  } else {
    const words = fs.readFileSync(path.join(base, language + '.words'), 'utf8')
      .toLowerCase().split(/\r?\n/).filter(w => w && [...w].every(c => alphabet.includes(c))).sort();
    function branch(start, stop, depth) {
      const edges = [];
      const end = words[start].length === depth;
      while (start < stop && words[start].length === depth) start++;
      while (start < stop) {
        const letter = words[start][depth];
        let next = start + 1;
        while (next < stop && words[next][depth] === letter) next++;
        edges.push(alphabet.indexOf(letter), branch(start, next, depth + 1));
        start = next;
      }
      return store(end, edges);
    }
    root = branch(0, words.length, 0);
  }
  const notice = fs.readFileSync(path.join(base, license), 'utf8').trim().replaceAll('*/', '* /');
  const compressed = zlib.deflateRawSync(Buffer.from(bytes), { level: 9 });
  const packed = compressed.toString('base64').match(/.{1,120}/g).join('\n');
  const code = '/*! Modified dictionary data, generated from ' + source + ' by tools/build-proof-dictionaries.mjs\n'
    + notice + '\n*/\nself.installProofDictionary("' + language + '", "' + alphabet + '", ' + root + ', ' + '\u0060\n' + packed + '\n\u0060, "deflate-raw");\n';
  fs.writeFileSync('public/js/features/proof-' + language + '.js', code);
  console.log(language, nodes.size, bytes.length);
}
