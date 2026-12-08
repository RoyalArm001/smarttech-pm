// RN 0.85.3 uses a Gradle 9 wrapper with a resolver that references a removed Gradle field.
import fs from 'node:fs';
const project = new URL('../node_modules/@react-native/gradle-plugin/',import.meta.url);
const version = JSON.parse(fs.readFileSync(new URL('package.json',project))).version;
if (version === '0.85.3') {
  const file = new URL('settings.gradle.kts',project);
  const text = fs.readFileSync(file,'utf8');
  const plugin = 'id("org.gradle.toolchains.foojay-resolver-convention").version';
  const compatible = text.replace(plugin+'("0.5.0")',plugin+'("1.0.0")');
  if (!compatible.includes(plugin+'("1.0.0")')) throw new Error('Review React Native Gradle resolver configuration');
  if (text !== compatible) fs.writeFileSync(file,compatible);
}
