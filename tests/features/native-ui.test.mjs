import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const labels = JSON.parse(read('resources/native-ui.json'));
const slots = text => [...text.matchAll(/\{\d+(?::[^}]+)?\}/g)].map(m => m[0]).sort();

test('Native strings have matching Armenian, English and Russian placeholders', () => {
  for (const [key, translations] of Object.entries(labels)) {
    for (const lang of ['hy', 'en', 'ru']) {
      assert.ok(translations[lang]?.trim(), key + ' missing in ' + lang);
      assert.deepEqual(slots(translations[lang]), slots(translations.hy), key + ' in ' + lang);
      if (lang !== 'hy') assert.doesNotMatch(translations[lang], /[\u0530-\u058f]/, key);
    }
  }
});

test('Native labels, Android menu actions and WPF resources exist in the packaged catalog', () => {
  for (const dir of ['desktop/windows', 'mobile/mail-android/src/com/royalarm/mailbebest']) {
    for (const name of readdirSync(new URL('../../' + dir, import.meta.url))) {
      if (!/\.(cs|xaml|java)$/.test(name)) continue;
      const source = read(dir + '/' + name);
      const references = /(?:DynamicResource ui\.|Ui\.[Tt]\("|actions\.add\("|bindLogin\(\w+, "|login(?:Title|Text|Field|Button)\(\w+, ")(\w+)/g;
      for (const [, key] of source.matchAll(references)) {
        assert.ok(Object.hasOwn(labels, key), name + ' missing ' + key);
      }
    }
  }
});
