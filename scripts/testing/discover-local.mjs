// Run from server with node scripts/testing/discover-local.mjs <isolated-result-directory>.
// Keep the cross-repository source inventory in the private app checkout.
// Reads source and sanitized local runner summaries only. Does not contact an app or a provider.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import ts from 'typescript';

const out = '../app/audit/local-test-discovery';
const dir = process.argv[2];
if (!dir || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
  throw new Error('Provide a directory of isolated runner logs');
}
if (!fs.existsSync(path.join(out, 'CASES.json'))) {
  throw new Error('Check out the private app repository alongside server to generate the combined audit.');
}
const read = file => fs.readFileSync(file, 'utf8').replace(/\r/g, '');
const save = (file, value) => fs.writeFileSync(path.join(out, file), (typeof value === 'string' ? value : JSON.stringify(value)) + '\n');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const cases = JSON.parse(read(out + '/CASES.json'));
const baseline = JSON.parse(read(out + '/BASELINE.json'));
const list = (folder, prefix) => fs.existsSync(folder) ? fs.readdirSync(folder, { recursive: true })
  .map(f => prefix + '/' + f.replaceAll('\\', '/')).filter(f => /\.(?:[cm]?[jt]sx?|prisma|sql)$/.test(f) && !/\.d\.ts$/.test(f)) : [];
const filePath = f => '../' + f;
const sources = [
  ...['app', 'agent', 'lib', 'components', 'hooks', 'prisma', 'scripts', 'public'].flatMap(f => list(f, 'server/' + f)),
  ...['src', 'plugins', 'scripts'].flatMap(f => list('../app/' + f, 'app/' + f)),
  'server/proxy.ts', 'server/next.config.ts', 'app/app.config.ts',
].filter(f => fs.existsSync(filePath(f))).sort();
const tests = [...list('tests','server/tests'), ...list('e2e','server/e2e'), ...list('../app/tests','app/tests')].sort();
const tools = { typescript: ts.version, node: process.version };
const testIds = new Map();
const testCases = [];
const symbolLinks = new Map();
function parse(f, code) {
  return ts.createSourceFile(f, code, ts.ScriptTarget.Latest, true, f.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}
const loc = (src, node) => src.getLineAndCharacterOfPosition(node.getStart(src)).line + 1;
for (const f of tests) {
  const code = read(filePath(f));
  const src = parse(f, code);
  const id = tests.indexOf(f);
  const names = [];
  function visit(node) {
    if (ts.isCallExpression(node) && /^(test|it)(\.only|\.skip|\.todo)?$/.test(node.expression.getText(src))) {
      const title = node.arguments[0];
      if (title) {
        const label = ts.isStringLiteralLike(title) ? title.text : '[generated]';
        const line = loc(src,node);
        names.push([line,label]);
        if (label !== '[generated]') {
          const list = testIds.get(label) ?? [];
          list.push([id,line]);
          testIds.set(label,list);
        }
      }
    }
    if (ts.isIdentifier(node) && node.text.length > 6) {
      const key = node.text;
      if (!symbolLinks.has(key)) symbolLinks.set(key,new Set());
      symbolLinks.get(key).add(id);
    }
    ts.forEachChild(node,visit);
  }
  visit(src);
  testCases.push(names);
}
const routeList = [], files = [], screens = [], bridges = new Set();
const verbs = /^(GET|PATCH|POST|DELETE|PUT|HEAD|OPTIONS)$/;
function role(route, verb) {
  if (route.startsWith('/api/admin/') || route.startsWith('/api/moderator/')) return 'staff';
  if (route.startsWith('/api/internal/')) return 'service';
  if (route.startsWith('/api/auth/') || route === '/api/account/phone') return 'authentication';
  if (verb === 'DELETE' && ['/api/account/profile','/api/push/subscribe','/api/mobile/push/register'].includes(route)) return 'privacy';
  if (route.endsWith('/contact') || (verb !== 'GET' && /^\/api\/(account|marketplace|notifications|push|mobile)\b/.test(route))) return 'verified';
  if (route === '/api/chat') return 'read-only help with consent';
  return 'inspect session and visibility';
}
for (const file of sources) {
  const code = read(filePath(file));
  const id = files.length;
  const record = { file, sha256: hash(code), symbols: [], branches: [], actions: [], references: [] };
  files.push(record);
  if (/\.(sql|prisma)$/.test(file)) {
    for (const [index,line] of code.split('\n').entries()) {
      const match = line.match(/^\s*(model|enum|CREATE (?:OR REPLACE )?(?:TRIGGER|FUNCTION|UNIQUE INDEX|POLICY))\s+("?[\w.]+"?)/i);
      if (match) record.actions.push([index+1,match[1],match[2]]);
    }
    continue;
  }
  const src = parse(file, code);
  const isRoute = file.endsWith('/route.ts');
  const page = file.startsWith('app/src/app/') || file.endsWith('/page.tsx');
  const found = new Set();
  if (page) screens.push([id,1,'route',file.split('/').at(-1)]);
  const endpoint = (node,name) => {
    if (!isRoute || !verbs.test(name) || found.has(name)) return;
    found.add(name);
    const route = file.slice('server/app'.length, -'/route.ts'.length);
    const body = node.getText(src);
    const guard = [...new Set(body.match(/\b(?:phoneDenial|requirePhone|getAuthSession|require\w*Admin\w*|withEvidenceProtection|[a-zA-Z]+Authorized|[a-zA-Z]+Permission)\b/g) ?? [])];
    routeList.push({ id, line: loc(src,node), method:name, route, role:role(route,name), guard });
  };
  function visit(node,owner = '') {
    const line = () => loc(src,node);
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)))) {
      owner = node.name?.getText(src) ?? 'default';
      const links = symbolLinks.get(owner);
      record.symbols.push([line(),owner,...(links ? [[...links].slice(0,10)] : [])]);
      if (ts.isFunctionDeclaration(node) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) endpoint(node,owner);
      if (/Screen$/.test(owner)) screens.push([id,line(),'screen',owner]);
    }
    if (isRoute && ts.isVariableStatement(node) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const d of node.declarationList.declarations) endpoint(node,d.name.getText(src));
    }
    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const el of node.exportClause.elements) endpoint(node,el.name.text);
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const name = node.moduleSpecifier.text;
      if (/^(react-native|expo|@react-native|@expo)/.test(name)) {
        bridges.add(name);
        record.references.push([line(),name]);
      }
    }
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isCaseClause(node) || ts.isCatchClause(node) ||
        ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
      record.branches.push([line(), ts.isBinaryExpression(node) ? node.operatorToken.getText(src) : ts.SyntaxKind[node.kind]]);
    }
    if (ts.isCallExpression(node)) {
      const call = node.expression.getText(src);
      if (/^(prisma|tx)\.\w+\.(create|delete|upsert|update)|^(api|router|navigation)\.\w+$|^(fetch|tool|generateText|streamText|setInterval)$|\.(mutate|mutateAsync|send|enqueue|publish|subscribe|execute|dispatch|queue|write|remove|requestPermissionsAsync)$/.test(call)) {
        record.actions.push([line(),call.slice(0,78),owner]);
      } else if (/\.(min|max|length|limit|take|slice)$/.test(call) && node.arguments[0] && ts.isNumericLiteral(node.arguments[0])) {
        record.actions.push([line(),'boundary '+call.split('.').at(-1)+' '+node.arguments[0].text,owner]);
      }
    }
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tag = node.tagName.getText(src);
      if (/Screen$|Modal|Dialog|Sheet|ScrollView|FlatList|SectionList|Keyboard|ChatComposer|ActionMenu/.test(tag)) {
        const span = ts.isJsxOpeningElement(node) ? node.parent : node;
        const content = span.getText(src);
        const controls = [...content.matchAll(/<([A-Z]\w+|button|input|textarea)\b/g)].map(m=>m[1]);
        screens.push([id, line(), tag, owner, controls[1] ?? '-', controls.at(-1) ?? '-',
          [...new Set(content.match(/insets\.bottom|paddingBottom|safeArea|keyboard\w+|footer|ListFooterComponent|onEndReached|FormKeyboardScrollView/gi) ?? [])]]);
      }
      for (const prop of node.attributes.properties) {
        if (ts.isJsxAttribute(prop) && /^on(Press|Click|Swipe|Submit|Change|RequestClose|LongPress|Scroll|EndReached|Focus)/.test(prop.name.getText(src)))
          record.actions.push([line(),tag+'.'+prop.name.getText(src),owner]);
      }
    }
    ts.forEachChild(node,child => visit(child,owner));
  }
  visit(src);
}
const inventory = { tools, schema: { symbols: 'line,name,possible test file indexes only; lexical match does not establish coverage',
  actions:'line,symbol,owner or schema object', branches:'line,syntax; index disambiguates nested expressions', screens:'source file index,line,kind,owner,first and last static tags,layout hints' },
  files, routeList, screens, nativeImports: [...bridges].sort(), tests, testCases };
save('INVENTORY.json',inventory);
const commands = {
  guardRecheck: "node --import ./scripts/testing/isolated-model-provider.mjs node_modules/tsx/dist/cli.mjs --test --test-name-pattern=\"local access matrix|report targets, self\" tests/phone-verification.db-integration.test.ts",
  "before": "node --import ./scripts/testing/isolated-model-provider.mjs node_modules/tsx/dist/cli.mjs --test --test-name-pattern=\"local access matrix\" tests/phone-verification.db-integration.test.ts",
  "after": "node --import ./scripts/testing/isolated-model-provider.mjs node_modules/tsx/dist/cli.mjs --test --test-name-pattern=\"local access matrix\" tests/phone-verification.db-integration.test.ts",
  "unit": "node scripts/test.mjs --test-concurrency=3",
  "db": "$cases = @(Get-ChildItem tests/*.test.ts | Where-Object { Select-String -LiteralPath $_.FullName -Pattern 'SMARTSTORE_DB_INTEGRATION' -Quiet } | ForEach-Object { 'tests/'+$_.Name });node scripts/test.mjs --test-concurrency=1 @cases",
  "browser": "node node_modules/@playwright/test/cli.js test --retries=0 --output=\"$checkDir/results\" --reporter=list",
  "browser2": "node node_modules/@playwright/test/cli.js test --retries=0 --output=\"$checkDir/results\" --reporter=list",
  "mobile": "node --experimental-strip-types --test --test-concurrency=2 tests/*.test.mjs tests/*.test.cjs",
  "mobileCheck": "pnpm.cmd check",
  "mobileFocus": "node --experimental-strip-types --test --test-concurrency=2 tests/my-listings-empty-state.test.cjs tests/listing-similar-*.test.cjs tests/phone-verification.test.cjs tests/ota-config.test.cjs tests/conversation-swipe.test.cjs",
  "unitFinal": "node scripts/test.mjs --test-concurrency=3",
  "dbFinal": "$cases = @(Get-ChildItem tests/*.test.ts | Where-Object { Select-String -LiteralPath $_.FullName -Pattern 'SMARTSTORE_DB_INTEGRATION' -Quiet } | ForEach-Object { 'tests/'+$_.Name });node scripts/test.mjs --test-concurrency=1 @cases",
  "browserFinal": "node node_modules/@playwright/test/cli.js test --workers=2 --retries=0 --output=\"$checkDir/verifiedBrowser\" --reporter=list",
  "serverTypesFinal": "pnpm.cmd exec tsc --noEmit --incremental false",
  "mobileCheckFinal": "pnpm.cmd check",
  "appVerified": "node --experimental-strip-types --test --test-concurrency=2 tests/*.test.mjs tests/*.test.cjs",
  "serverLint": "pnpm.cmd lint",
  "otaInspect": "node node_modules/expo/bin/cli config --type public --json (offline, fixture id)",
  "appLinkedFinal": "node --experimental-strip-types --test --test-concurrency=2 tests/*.test.mjs tests/*.test.cjs",
  "serverReviewFinal": "node scripts/test.mjs --test-concurrency=3",
  "otaLinked": "pnpm exec expo config --type introspect --json (offline, preview and production, Android and iOS metadata checks)"
};
const runs = {}, outcomes = [], gates = new Map();
for (const [name, command] of Object.entries(commands)) {
  const log = path.join(dir,name + '.log'), meta = path.join(dir,name + '.json');
  if (!fs.existsSync(log) || !fs.existsSync(meta)) continue;
  const text = read(log);
  const info = JSON.parse(read(meta).replace(/^\uFEFF/,''));
  const count = (tap, pw) => Number(text.match(new RegExp('^# '+tap+' (\\d+)', 'm'))?.[1] ??
    text.match(new RegExp('^  (\\d+) '+pw+'\\b', 'm'))?.[1] ?? 0);
  runs[name] = {command, ...info, sha256: hash(text), passed:count('pass','passed'), failed:count('fail','failed'),
    skipped: count('skipped','skipped'), cancelled: count('cancelled','interrupted')};
  if (!['dbFinal','unitFinal','appVerified','browserFinal','appLinkedFinal','serverReviewFinal'].includes(name)) continue;
  const lines = text.split('\n');
  lines.forEach((line,i) => {
    const gate = line.match(/^# guard (.+) verified-invalid-fixture (.+)/);
    if (gate && !info.exit) gates.set(gate[1],[gate[2],i+1]);
    const pw = line.match(/^\s*(ok|x|-)\s+(\d+) \[([^\]]+)\] › (e2e[^:]+):(\d+):\d+ › (.+?)(?: \([\d.]+(?:m?s|m)\))?$/);
    const tap = line.match(/^\s*(not ok|ok) (\d+) - (.+?)( # SKIP.*)?$/);
    if (!pw && !tap) return;
    const label = pw?.[6] ?? tap[3];
    const result = pw?.[1]==='-' || tap?.[4] ? 'SKIPPED' : (pw?.[1] ?? tap[1])==='ok' ? 'PASS' : 'FAIL';
    const targets = pw ? [[tests.indexOf('server/'+pw[4].replaceAll('\\','/')),Number(pw[5])]] : testIds.get(label);
    // Keep generated titles out of the report unless they map to literal test source.
    outcomes.push([name,i+1,result,targets?.length === 1 ? targets[0] : null,pw?.[3] ?? 'node']);
  });
}
save('RECEIPTS.json',{runs, schema:'suite,log line,status,test source [file index, line] when unique,platform. Subtests are nested. Runner summaries are authoritative.',outcomes});
const links = [];
const guards = routeList.map(r => {
  const title = r.method+' '+r.route, hit = gates.get(title);
  if (hit) links.push({test_id:title,source_file:files[r.id].file+':'+r.line,source_symbol:r.method,feature:r.route,
    scenario:'unauthenticated and unverified; two verified identities with placeholder or missing target',type:'HTTP handler + PostgreSQL',risk:'critical',origin:'new',platform:'server',
    expected:'401, 403 with verification code, then normal resource and input checks',
    actual:'401, 403, '+hit[0],proof:'dbFinal:'+hit[1],status:'PASS',blocker:null});
  return '| '+title+' | '+files[r.id].file+':'+r.line+' | '+r.role+' | '+(r.guard.join(', ') || 'delegated / inspect')+' | '+
    (hit ? '401 / 403 / '+hit[0]+' · dbFinal:'+hit[1] : 'Not separately measured')+' |';
});
save('SECURITY_MATRIX.md',[
  '# HTTP access and write checks',
  'With enforcement on, the PostgreSQL matrix calls discovered customer handlers before payload validation. The two allowed sessions exercise malformed requests, not proof of ownership or success. The two-sided report test separately checks valid writes, non-participant, owner, repeat, missing profile, self-report and retained messages.',
  'The pre/post batch counts cover reports, user reports, messages, idempotency rows, queued deliveries, listings and evidence. They do not prove the absence of every possible write. Authentication, OTP, account erasure and push opt-out retain their own controls. Hamad answers questions and has no marketplace execution tool. The core guard validates the current account, session version and verified phone digest. Verification must be enabled on the server.',
  'Handler symbols are lexical hints only. “Not separately measured” means no four-identity result in this matrix.',
  '| Method and path | Source | Intended audience | Local guard names | Guest / unverified / verified fixtures |',
  '|---|---|---|---|---|', ...guards
].join('\n'));
save('SCREEN_ENDS_KEYBOARD_MATRIX.md',[
  '# Viewports and navigation',
  'The entries below are static JSX locations. The endpoints are tags, not evidence of visibility, scrolling, focus, tap success or physical system inset size. All physical measurements remain blocked here. Web Chromium is tracked separately.',
  '| Source | Container | Scope | First / last tag | Layout references | Android / iOS |','|---|---|---|---|---|---|',
  ...screens.map(([id,n,k,owner,a,b,hints])=>'| '+files[id].file+':'+n+' | '+k+' | '+owner+' | '+(a??'-')+' / '+(b??'-')+' | '+(hints?.join(', ')||'inspect parent')+' | BLOCKED / BLOCKED |')
].join('\n'));
save('PLATFORM_PARITY_MATRIX.md',[
  '# Platform evidence',
  'Expo Router and shared TypeScript execute against the same API contract. No signed native build, ADB target or iOS simulator was used. No evidence of physical delivery or cross-device synchronization is claimed.',
  '| Capability | Local evidence | Android | iOS |','|---|---|---|---|',
  '| OTP, navigation | phone-verification.test.cjs and dbFinal | Native check pending | Native check pending |',
  '| Inbox | conversation-swipe.test.cjs and dbFinal | Back and IME unmeasured | Edge pop and keyboard unmeasured |',
  '| OTA | ota-config.test.cjs and offline config checks in EXECUTION_LOG.md | Needs linked binary | Needs linked binary |',
  ...[...bridges].sort().map(b=>'| '+b+' | Static import | Unverified | Unverified |')
].join('\n'));
save('TEST_DISCOVERY_MATRIX.json',{
  note:'Reference INVENTORY.json by zero-based file and row index. A discovered branch or candidate is not a pass. RECEIPTS.json maps logged tests with a unique source where available. The case list is the original acceptance checklist, not test results.',
  measured:links,
  rules:{
    default:{status:'DISCOVERED',blocker:'No individual runtime trace mapped. Evaluate the linked suite separately.',origin:'discovery'},
    symbols:'For each symbol test valid return, failure, state and re-entry. Potential test imports are lexical only.',
    branches:'For each position exercise true/false, short-circuit, exception or switch alternatives. No inferred coverage.',
    actions:'For every position exercise guarded success, refusal without persistent changes, duplicate, retry and cancellation. For numeric limits use n-1, n, n+1.',
    ids:'fileIndex:collection:rowIndex. Positions, enclosing symbols, controls and calls are stored once in INVENTORY.json.'
  },
  discovered:files.map((f,id)=>[id,f.symbols.length,f.branches.length,f.actions.length,
    /phone|auth|report|evidence|conversation|listing|security|payment/i.test(f.file)?'high':'normal',f.file.startsWith('app/')?'Android+iOS(shared)':'server/web']),
  checklist:cases.map(([line,id])=>[id,line,/^(NAV|KEY|UI|P\d)/.test(id)?'BLOCKED: native measurement required':'DISCOVERED: compare individual assertions, not a suite-wide pass'])
});
save('EXECUTION_LOG.md',[
  '# Isolated local runs',
  'Runner '+tools.node+', TypeScript '+tools.typescript+'. Local file fixtures or loopback PostgreSQL on the disposable smartstore_codex_test database. Isolated model and SMS transports. Node socket guard, local Chromium proxy. No production services, message delivery or store submission. Elapsed times can include host suspensions.',
  ...Object.entries(runs).map(([n,r])=>'## '+n+'\n\n    '+r.command+'\n\nExit '+r.exit+' · '+r.seconds+' s · passed '+r.passed+' · failed '+r.failed+' · skipped '+r.skipped+' · cancelled '+r.cancelled+' · log SHA-256 '+r.sha256),
  'The last server lint rerun follows a CommonJS preloader import and local variable naming fix. The earlier lint run had five errors. Original test failures recorded before reruns. Early HTTP matrix reached unrelated validation and writes. A catalog assertion still expected 33 triggers instead of 37. The first browser run blocked wildcard DNS binding. The next hit an obsolete moderation selector and a suspended network. Final browser checks target compact report links and keep the full assertions. Shared report and rating changes needed corresponding host and transaction fixture updates.'
].join('\n\n'));
const changeRows = ['# Regression inventory','The baseline includes the original uncommitted work. File change is not a behavioral result. See RECEIPTS.json for test results and unlinked gaps.','| Repository | File | Compared with baseline |','|---|---|---|'];
for (const repo of ['server','app']) {
  const pre = path.resolve('../.git/'+repo+'-v8-pre.json');
  if (!fs.existsSync(pre)) continue;
  const entries = JSON.parse(read(pre));
  if (hash(JSON.stringify(entries)) !== baseline[repo].digest) throw new Error('Baseline mismatch');
  const refs = new Map(entries);
  for (const file of new Set([...refs.keys(), ...sources.concat(tests).filter(f=>f.startsWith(repo+'/')).map(f=>f.slice(repo.length+1))])) {
    const fn = '../'+repo+'/'+file;
    const label = !fs.existsSync(fn)?'missing':!refs.has(file)?'new':refs.get(file)===hash(fs.readFileSync(fn))?'unchanged':'modified';
    if (label !== 'unchanged') changeRows.push('| '+repo+' | '+file+' | '+label+' |');
  }
}
if (changeRows.length>4) save('REGRESSION_MATRIX.md',changeRows.join('\n'));
const counts = ['actions','branches','symbols'].map(key=>key+' '+files.reduce((n,r)=>n+r[key].length,0)).join(', ');
save('COVERAGE_GAPS.md',[
  '# حدود الإثبات المحلي',
  'الجرد يستخرج المواضع من الكود. لا يثبت وصول التنفيذ إليها كلها. لا يمثل عدد عبارات الشرط أو أسماء الدوال نسبة تغطية.',
  'تتطلب قياسات نهاية الصفحة وحجب لوحة المفاتيح والرجوع بالإيماءة وإشعارات النظام والكاميرا والتبديل بين جهازين بيئة أجهزة معزولة. لم تُختبر على عتاد فعلي. لم تُرسل رسائل ولم تُختبر خدمات حية.',
  'فحص الأدوار العام يستخدم هدفًا مفقودًا أو جسمًا فارغًا للمستخدمين الموثقين. اختبارات البلاغات تضيف أهدافًا حقيقية مصطنعة. لم تثبت كل تباديل الملكية والأدوار أو آثار الرفض لكل عملية على حدة.',
  'لم تُثبت جميع حالات السباق أو حقن الأعطال أو الاختبارات الطفرية لكل فرع. مطابقة أسماء الرموز لا تعد تغطية. السجلات تتضمن النتائج الأولية والإعادات ويجب عدم جمع الإجماليات المتداخلة.',
  'يتطلب اختبار استقبال التحديث الهوائي نسخة أصلية متوافقة مع مشروع Expo على جهاز فعلي. لم يُنشر تحديث.'
].join('\n\n'));
save('FINAL_SUMMARY.md',[
  '# نتائج التحقق المحلي',
  'تغيّرت حراسة إجراءات العملاء والبلاغات والتحقق قبل إنشاء الإعلان، وإخفاء المحادثة دون إتلاف السجل في العامل المجدول. ثُبّت معرّف مشروع Expo في إعدادات التطبيق وفُصلت قناة المعاينة عن الإنتاج.',
  'Source files '+files.length+', endpoints '+routeList.length+', protected HTTP probes '+links.length+', static screen and container sites '+screens.length+', '+counts+'.',
  '| Run | Exit | Pass | Fail | Skip |','|---|---|---|---|---|',
  ...['serverReviewFinal','dbFinal','browserFinal','appLinkedFinal','mobileCheckFinal','serverTypesFinal','serverLint','otaLinked','guardRecheck'].map(k=>{
    const r=runs[k];return r?'| '+k+' | '+r.exit+' | '+r.passed+' | '+r.failed+' | '+r.skipped+' |':'| '+k+' | pending | — | — | — |';
  }),
  '',
  'التدقيق وفحص الأنواع وفحص إعدادات Expo أوامر تحقق يقاس نجاحها برمز الخروج صفر. الإعادة الأخيرة لا تُضاف إلى الإجمالي. تخطّى Playwright تكرار اختبار الأداء في مشروع الجوال لأن الفحص المكتبي يختبر المقاسات نفسها.',
  '',
  'انظر COVERAGE_GAPS.md قبل اتخاذ قرار النشر. لا يعني اجتياز الفحوص المحلية اعتماد نسخة إنتاجية.'
].join('\n'));
console.log({files:files.length,endpoints:routeList.length,guards:links.length,sites:screens.length,counts,cases:cases.length});
