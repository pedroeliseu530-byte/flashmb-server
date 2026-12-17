// publicar.js - publica uma versão nova da app
// uso: node publicar.js 1.1        (ou: node publicar.js 1.1 obrigatoria)
const fs = require('fs'), path = require('path'), cp = require('child_process');
const HOME = process.env.HOME, S = __dirname, P = path.join(HOME, 'FLASH-MB');
const G = path.join(P, 'app/build.gradle.kts');
const nome = process.argv[2], obrig = process.argv[3] === 'obrigatoria';
if (!/^\d+(\.\d+)+$/.test(nome || '') || (process.argv[3] && !obrig)) {
  console.log('Uso: node publicar.js 1.1   ou   node publicar.js 1.1 obrigatoria');
  process.exit(1);
}
const antes = fs.readFileSync(G, 'utf8');
const m = antes.match(/versionCode\s*=\s*(\d+)/);
if (!m || !/versionName\s*=\s*"[^"]*"/.test(antes)) { console.log('PAROU: não encontrei a versão em build.gradle.kts'); process.exit(1); }
const code = Number(m[1]) + 1;
fs.writeFileSync(G, antes.replace(m[0], 'versionCode = ' + code).replace(/versionName\s*=\s*"[^"]*"/, 'versionName = "' + nome + '"'));
console.log('A compilar a versão ' + nome + '...');
try {
  cp.execSync('gradle assembleDebug > "' + HOME + '/build.log" 2>&1', { cwd: P });
} catch (e) {
  fs.writeFileSync(G, antes);
  console.log(fs.readFileSync(HOME + '/build.log', 'utf8').split('\n').slice(-30).join('\n'));
  process.exit(1);
}
fs.mkdirSync(path.join(S, 'app'), { recursive: true });
fs.copyFileSync(path.join(P, 'app/build/outputs/apk/debug/app-debug.apk'), path.join(S, 'app/flashmb.apk'));
fs.writeFileSync(path.join(S, 'versao.json'), JSON.stringify({ code, nome, obrigatoria: obrig }));
try {
  cp.execSync('git add -f app/flashmb.apk versao.json && git commit -m "versao ' + nome + '" && git push', { cwd: S, stdio: 'inherit' });
  console.log('PUBLICADO ' + nome + (obrig ? ' (obrigatória)' : ''));
} catch (e) { console.log('Compilou, mas o envio falhou. Corre: cd ~/flashmb-server && git push'); }
