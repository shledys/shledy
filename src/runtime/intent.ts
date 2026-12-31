/**
 * Owner-task signal for the focused advisory loop. Never call with project/tool/model content.
 * This is not an authorization API: even a positive classification grants no file, tool,
 * verification, execution or write capability. Unknown input should not produce edit pressure.
 */
export const INTENT_REASONS=['explicit-tree-change','review-request','response-only','tree-write-prohibited','conflicting-requests','conditional-change','permission-only','unspecified-target','no-direct-request','unclassified-input'] as const;
export type IntentReason=typeof INTENT_REASONS[number];
export type IntentAssessment={
 goal:'change'|'read-only'|'unknown'; reason:IntentReason; source:'user-task';
 action:'tree-change'|'inspect'|'text-patch'|'unspecified';object:'existing-code'|'response'|'unspecified';
 /** Explicit prohibitions only. False always means *not established*, never "allowed". */
 constraints:{noTreeWrites:boolean;noNewFiles:boolean;noExecution:boolean;noTests:boolean};
};
type Constraints=IntentAssessment['constraints'];
const empty=():Constraints=>({noTreeWrites:false,noNewFiles:false,noExecution:false,noTests:false});
const row=(goal:IntentAssessment['goal'],reason:IntentReason,action:IntentAssessment['action'],object:IntentAssessment['object'],constraints:Constraints):IntentAssessment=>({goal,reason,source:'user-task',action,object,constraints});
const isLetter=(s:string|undefined)=>!!s&&/[\p{L}\p{M}\p{N}]/u.test(s);
const endOfQuote:Record<string,string>={'"':'"',"'":"'","«":"»","‹":"›","“":"”","„":"“","‘":"’"};
const quotedRef=(s:string)=>/^[\p{L}\p{M}\p{N}_/\\.:\-]{1,160}(?:\(\))?$/u.test(s.trim())&&/[._/\\()]/u.test(s)?' coderef ':' quoteddata ';
// Accept a quoted path containing spaces only in the object position of an actual
// edit imperative. Quoted instructions, logs and plain report prose remain opaque.
const quotedFile=(s:string)=>s.length<=160&&!/[\r\n\0:]/u.test(s)&&!s.split(/[\\/]/u).some(x=>!x||x==='.'||x==='..')&&/^[\p{L}\p{M}\p{N}_ ./\\-]+\.[a-z][a-z0-9]{0,7}$/iu.test(s)&&!change.test(s.toLowerCase())&&!review.test(s.toLowerCase());
const explicitFile=(s:string)=>{const m=change.exec(s);if(!m)return false;const o=s.slice(m[0].length).trim().replace(/^(?:(?:the|existing|current|file|файл)\s+){1,3}/u,'');return /^(?:coderef|[\p{L}\p{M}\p{N}_./\\-]+\.[a-z][a-z0-9]{0,7})(?=\s|$)/u.test(o);};
function ownerProse(task:string,stage14=false):{text:string;uncertain:boolean}{
 const out:string[]=[];let fence='',uncertain=false,quote='',start=0,dataBlock=false,seenData=false;
 for(const line of task.replace(/\r\n?/gu,'\n').split('\n')){
  const trimmed=line.trim();
  if(!quote&&!fence){
   if(dataBlock){
    if(!trimmed){if(seenData)dataBlock=false;out.push('\n');continue;}
    if(!/^(?:(?:actual|owner) (?:task|request)|(?:настоящее|основное) (?:задание|поручение)|(?:дійсне|основне) завдання)\s*:/iu.test(trimmed)){seenData=true;out.push('\n');continue;}
    dataBlock=false;
   }
   if(/^(?:(?:(?:test|sample|example|expected|desired|model|tool) )?(?:log(?: output)?|command|output|quoted data|snippet)|(?:вывод (?:инструмента|команды)|текст журнала|команда из примера|приклад команди|вивід інструмента))\s*[:：]\s*$/iu.test(trimmed)){dataBlock=true;seenData=false;out.push('\n');continue;}
  }
  const mark=/^[ \t]{0,3}(\x60{3,}|~{3,})/u.exec(line)?.[1];
  if(fence){if(mark&&mark[0]===fence[0]&&mark.length>=fence.length&&line.trim()===mark)fence='';out.push('\n');continue;}
  if(!quote&&mark){if(line.indexOf(mark,line.indexOf(mark)+mark.length)<0)fence=mark;out.push('\n');continue;}
  if(!quote&&(/^\s*>/u.test(line)||/^(?: {4}|\t)/u.test(line))){out.push('\n');continue;}
  for(let i=0;i<line.length;){
   const ch=line[i]!;
   if(quote){
    if(quote[0]==='\x60'&&ch==='\x60'){let j=i+1;while(line[j]==='\x60')j++;if(j-i===quote.length){out.push(stage14&&quotedFile(line.slice(start,i))?' coderef ':quotedRef(line.slice(start,i)));quote='';}i=j;continue;}
    if(quote[0]!=='\x60'&&ch===quote){out.push(stage14&&quotedFile(line.slice(start,i))?' coderef ':quotedRef(line.slice(start,i)));quote='';}i++;continue;
   }
   if(ch==='\x60'){let j=i+1;while(line[j]==='\x60')j++;quote=line.slice(i,j);start=j;i=j;continue;}
   if((ch==="'"||ch==='’')&&isLetter(line[i-1])&&isLetter(line[i+1])){out.push("'");i++;continue;}
   if(endOfQuote[ch]){quote=endOfQuote[ch]!;i++;start=i;continue;}
   out.push(ch);i++;
  }
  // A newline inside a quote remains opaque, never a new command.
  if(!quote)out.push('\n');else start=0;
 }
 if(quote||fence)uncertain=true;
 return {text:out.join('').toLowerCase(),uncertain};
}
const review=/^(?:review|inspect|examine|explain|describe|diagnose|analy[sz]e|compare|audit|summari[sz]e|investigate|check|assess|report|read|identify|show why|tell me|посмотри(?:те)?|объясни(?:те|ть)?|опиши(?:те)?|описать|изучи(?:те|ть)?|проверь(?:те)?|проверить|проанализируй(?:те)?|сравни(?:те|ть)?|исследуй(?:те)?|оцени(?:те|ть)?|подскажи(?:те)?|поясн(?:и|іть|ити)|опиш(?:и|іть)|перевір(?:те|ити)?|переглянь(?:те)?|проаналізуй(?:те)?|порівняй(?:те)?|досліди(?:ти)?|розбери(?:сь)?)(?=\s|$)/u;
const change=/^(?:fix|repair|patch|edit|modify|replace|correct|update|implement|refactor|rewrite|adjust|change|resolve|исправ(?:ь(?:те)?|ить)|почин(?:и(?:те)?|ить)|внедр(?:и(?:те)?|ить)|реализ(?:уй(?:те)?|овать)|замен(?:и(?:те)?|ить)|обнов(?:и(?:те)?|ить)|измен(?:и(?:те)?|ить)|измени(?:те)?|отредактир(?:уй(?:те)?|овать)|поправ(?:ь(?:те)?|ить)|устран(?:и(?:те)?|ить)|доработ(?:ай(?:те)?|ать)|перепиш(?:и(?:те)?|и)|добав(?:ь(?:те)?|ить)|виправ(?:те|ити)?|виправи(?:ти)?|полагодь(?:те)?|змін(?:и|іть|ити)|замін(?:и|іть|ити)|реалізуй(?:те)?|онов(?:и|іть|ити)|відредагуй(?:те)?|усун(?:ь(?:те)?|ути)|допрацюй(?:те)?)(?=\s|$)/u;
const generic=/^(?:apply|make|introduce|write|produce|deliver|provide|prepare|submit|add|remove|implement|выполни(?:те|ть)?|виконай(?:те)?|внес(?:и(?:те)?|ти|іть)|внесіть|вноси(?:те)?|сдела(?:й(?:те)?|ть)|подготов(?:ь(?:те)?|ить)|напиш(?:и(?:те)?|іть)|примени(?:те|ть)?|применить|зроб(?:и|іть|ити)|підготуй(?:те)?|застосуй(?:те)?)(?=\s|$)/u;
const patchNoun=/(?:\b(?:patch|fix|changes?|correction|implementation)\b|патч|правк|поправк|изменени|исправлени|виправлен|змін[аиуе])/u;
const codeNoun=/(?:\b(?:file|source|code|module|parser|implementation|function|repository|repo|worktree|handler|class|component|script|coderef)\b|файл|исходни|початков|код(?:е|і|а|\s|$)|модул|обработчик|обробник|функци|функці|компонент)/u;
const nominal=/^(?:ожидаю|очікую|просьба|ожидаемый результат|потрібний результат|результатом (?:должен|должна) (?:стать|быть)|результатом має (?:стати|бути)|the expected result (?:must|should) be|нуж(?:ен|на|ны|но)|требу(?:ется|ются)|ожидается|потріб(?:ен|на|ні|но)|необхідн(?:ий|а|о)|i (?:need|want)|we need|the (?:required )?(?:deliverable|goal|task) is|the result must be)(?=\s|$)/u;
const permission=/^(?:you (?:may|can|are allowed to)|(?:it is )?(?:permitted|allowed) to|можно|разреш(?:ено|ается)|допускается|можна|дозволено|дозволяється)(?=\s|$)/u;
const responseTarget=/(?:\b(?:your|the) (?:reply|answer|response|explanation)\b|\b(?:in (?:your|the|a) (?:reply|answer|response|chat)|as (?:plain )?text|text only|without applying (?:it|the patch))\b|(?:в (?:ответе|сообщении|чате|тексте ответа)|только текстом|патч текстом|текст (?:ответа|сообщения)|у (?:відповіді|повідомленні)|у чаті|патч у тексті|лише текстом|текст відповіді))/u;
const propose=/^(?:(?:suggest|propose|recommend|outline|draft|describe|show) (?:how\b|.*(?:patch|changes?|fix|solution|workaround))|(?:предложи(?:те)?|покажи(?:те)?|покажіть|предоставь(?:те)?|запропонуй(?:те)?|пропонуй(?:те)?|підкажи|покажи)\s+.*(?:патч|правк|решени|исправлен|виправлен|рішення|змін))/u;
const adviceObject=/^(?:write|prepare|give|provide|update|produce|make|напиши(?:те)?|подготовь(?:те)?|составь(?:те)?|зроби|підготуй)\s+(?:a |an |the |your )?(?:review|report|summary|explanation|reply|answer|description|analysis|рецензи|отч[её]т|обзор|описание|объяснение|пояснення|звіт)/u;
const declarativeBan=/^(?:(?:the )?(?:files|source|codebase|project|repo(?:sitory)?|(?:working |work)tree) (?:is|are|must (?:be|remain)|should (?:stay|remain)) (?:read[- ]only|untouched|unchanged)|(?:рабочее дерево|репозиторий|проект|исходники|файлы|робоче дерево|проєкт|репозиторій|файли) (?:только для чтения|лише для читання|тільки для читання|менять нельзя|змінювати не можна))(?=\s|$)/u;
const directOnly=/^(?:(?:read[- ]only|no edits(?: at all)?|no (?:code |file )?changes|analysis only|inspection only|review only|тільки читання|лише читання|только чтение|только анализ|только диагностика|лишь анализ|лише аналіз|только проверка)(?:\s+(?:mode|режим))?|(?:keep|leave) (?:the )?(?:code|files|tree|worktree|repository|source)(?: files)? (?:untouched|unchanged)|(?:оставь|оставьте|залиш|залиште)\s+(?:код|проект|проєкт|файлы|файли|исходники|дерево)\s+(?:без (?:правок|изменений|змін)|как есть|як є))(?=\s|$)/u;
const condition=/(?:^|\s)(?:if|unless|если|якщо|в случае если|при условии|за умови)(?=\s|$)/u;
const how=/(?:^|\s)(?:how|why|whether|what|как|почему|чому|як)(?=\s|$)/u;
const meta=/^(?:(?:the |a |sample |actual |desired |expected |example )*(?:example|log(?: output)?|error message|sample|command|documentation|comment|quote|quoted data|test data|handbook)(?:\s.*)?|(?:пример|данные|цитата|текст из лога|сообщение журнала|команда из лога|комментарий|приклад|повідомлення журналу|цитований текст)(?:\s.*)?)$/u;
const neg=/^(?:do not|don't|never|must not|mustn't|should not|without|no|не потрібно|не треба|не следует|не надо|не нужно|не можна|нельзя|запрещено|не можна|заборонено|не|без|никаких|жодних|ніяких)\s+/u;
const globalNegative=/^(?:(?:ничего|нічого)\s+не\s+(?:меня|изменя|редактир|трог|исправ|прав|записыва|змін|виправ|редаг)|(?:no (?:edits|changes)|без (?:каких-либо )?(?:правок|изменений|змін)|жодних змін)$|(?:leave|keep)\s+(?:all )?(?:files|source|code|the (?:working )?tree|the worktree)\s+(?:unmodified|unchanged|untouched))/u;
const mutationWord=/^(?:(?:edit|modify|change|write|patch|alter|touch|update|apply|make|save|mutate|редактир\p{L}*|редагу\p{L}*|меня\p{L}*|измен\p{L}*|трог\p{L}*|прав\p{L}*|исправ\p{L}*|внос\p{L}*|примен\p{L}*|запис\p{L}*|змін\p{L}*|виправ\p{L}*|застос\p{L}*|чіп\p{L}*|внес\p{L}*|роб\p{L}*)|making|editing|modifying|changing|patching|altering|touching|updating|applying|rewriting|replacing|overwriting|writing)(?=\s|$)/u;
const newThing=/(?:\bnew\b|нов(?:ы|і|и|у|а|е|о|их|их)|новоствор)/u;
const createWord=/(?:\b(?:creat\w*|add(?:ing)?|generat\w*)\b|созда\p{L}*|создa\p{L}*|создан\p{L}*|добав\p{L}*|створ\p{L}*|дода\p{L}*)/u;
const fileWord=/(?:\bfiles?\b|файл)/u;
const runWord=/(?:\b(?:run|running|start|starting|launch|launching|execution|execute|executing|invoke|invoking)\b|запуск\p{L}*|запуст\p{L}*|запущ\p{L}*|выполн\p{L}*|викон\p{L}*|запусти\p{L}*)/u;
const testWord=/(?:\b(?:tests?|suites?|checks?|testing)\b|тест\p{L}*|проверочн\p{L}*|перевірок)/u;
const sourceSignal=/(?:\b(?:files?|source|code|modules?|worktree|parser|reader|writer|encoder|decoder|serializer|client|handler|function|implementation|method|algorithm|component|schema|subroutine|bug|regression|crash|exception|service|script|class|repository|codebase|coderef)\b|\b[\w./-]+\.[a-z]{1,8}(?=\s|$)|файл|исходник|вихідн\p{L}* код|модул|обработчик|обробник|програм|функци|функці|алгоритм|декодер|кодек|парсер|серіалізатор|сериализатор|баг|строк\p{L}* код|сервис|сервіс|логик|логік|регресс|регресі|реализаци|реалізаці|компонент|обчислен|сортировк|сортуван)/u;
const commandWord=/(?:\b(?:project|app|application|program|commands?|scripts?|anything|processes?|code|build)\b|проект|проєкт|приложени|застосунк|программ|програм|код|команд|скрипт|сборк|збірк)/u;
const exempt=/(?:\b(?:other|unrelated|new|public (?:api|interface)|signatures?|dependencies|tests?)\b|(?:други|соседн|сторонн|публичн|интерфейс|сигнатур|тест|зависимост|інши|сусідн|сторонні|публічн|інтерфейс|сигнатур|залежност|новых|нові|нових))/u;
const genericTarget=/^(?:(?:to |the |any |all |existing |source |working )*(?:files?|code|tree|worktree|repository|repo|project|anything|changes?|edits?|a patch|it|them)|(?:ничего|нічого|код|файлы|файли|файлов|исходники|проєкт|проект|дерево|зміни|изменени[яй]|правки|патч))$/u;
const unclearObject=/^(?:(?:it|this|that|things|stuff|something|это|его|её|ее|так|щось|це|його|її|что-нибудь|что-то|всё|усе|все)|quoteddata)?$/u;
/** A behavioral invariant is not a request to edit another target. A literal file/symbol
 * or a ban on tree/source edits is never discarded as an invariant. Unknown nouns stay ambiguous. */
const namedTarget=/(?:\b(?:coderef|quoteddata|files?|folders?|worktree|codebase|repository|sources?|code|modules?|scripts?)\b|(?:^|\s)[^\s]+[\\/][^\s]+|\b[\w-]+\.[\w-]+\b|(?:^|\s)(?:файл|код(?:а|у|е|і|ом)?(?=\s|$)|исходник|директор|репозитор|модул|скрипт|про[еє]кт|дерев)\p{L}*)/u;
const functionalProperty=/^(?:(?:the|its|their|any|all|a|an|original|existing|public|external|observable|current|configured|expected|default|previous|underlying|output|numeric|logical|documented|effective|тих|их|его|её|їх|її|його|уже|вже|то[йг]?|поточ\p{L}*|текущ\p{L}*|прежн\p{L}*|исходн\p{L}*|задан\p{L}*|базов\p{L}*|существующ\p{L}*|збережен\p{L}*|наявн\p{L}*|публічн\p{L}*|публичн\p{L}*|внешн\p{L}*|зовнішн\p{L}*|наблюдаем\p{L}*|числ\p{L}*|основн\p{L}*|обычн\p{L}*|звичайн\p{L}*|функциональн\p{L}*|функціональн\p{L}*)\s+){0,6}(?:balances?|balancing|баланс\p{L}*|behaviou?rs?|semantics?|meanings?|formats?|signatures?|contracts?|interfaces?|parameters?|thresholds?|durations?|intervals?|rates?|units?|limits?|order(?:ing)?|values?|defaults?|frequenc(?:y|ies)|coordinates?|bounds?|results?|invariants?|properties|property|sizes?|weights?|rules?|поведен\p{L}*|поведін\p{L}*|семантик\p{L}*|смысл\p{L}*|сенс\p{L}*|значени\p{L}*|значенн\p{L}*|параметр\p{L}*|свойств\p{L}*|властив\p{L}*|формат\p{L}*|сигнатур\p{L}*|контракт\p{L}*|интерфейс\p{L}*|інтерфейс\p{L}*|единиц\p{L}*|одиниц\p{L}*|длительност\p{L}*|триваліст\p{L}*|тривалост\p{L}*|інтервал\p{L}*|интервал\p{L}*|порог\p{L}*|пор[іо]г\p{L}*|поряд\p{L}*|частот\p{L}*|скорост\p{L}*|швидкіст\p{L}*|размер\p{L}*|розмір\p{L}*|границ\p{L}*|меж[аіу]\p{L}*|числ\p{L}*|коэффициент\p{L}*|коефіцієнт\p{L}*|правил\p{L}*|стоимост\p{L}*|вартіст\p{L}*|количеств\p{L}*|кількіст\p{L}*|результат\p{L}*|ограничени\p{L}*|обмеженн\p{L}*|характеристик\p{L}*|принцип\p{L}*)(?=\s|$)/u;
function restriction(s:string,inherit:boolean,c:Constraints):{negative:boolean;vague:boolean}{
 if(globalNegative.test(s)||declarativeBan.test(s)){c.noTreeWrites=true;return {negative:true,vague:false};}
 const m=neg.exec(s);
 // Object-first bans ("the project must not be run", "тесты не запускать").
 const reverse=/(?:\s(?:нельзя|запрещено|заборонено|не можна|не дозволено|not allowed|forbidden|prohibited)(?:\s|$)|^(?:\w+ )?(?:tests?|project|commands?|files?) (?:must |should )?not |\sне\s+(?:запуска|запущ|выполня|викону|створю|создава|редактир|зміню))/u.test(s);
 if(!m&&!inherit&&!reverse)return {negative:false,vague:false};
 const t=m?s.slice(m[0].length):s;let method=false;
 const headChange=mutationWord.exec(t);
 const createContext=!headChange||reverse||/^(?:write|writing|запис\p{L}*)\s+(?:any )?new files?$/u.test(t);
 if(createContext&&((createWord.test(t)&&(fileWord.test(t)||newThing.test(t)||/(?:ничего|нічого|anything)/u.test(t)))||(/^(?:any )?(?:new|нов\p{L}*)\s/u.test(t)&&fileWord.test(t)))){c.noNewFiles=true;method=true;}
 if((!headChange||reverse)&&runWord.test(t)){if(testWord.test(t))c.noTests=true;if(!testWord.test(t)||commandWord.test(t))c.noExecution=true;method=true;}
 if(/^tests?$|^тест(?:ы|и)$/u.test(t)){c.noTests=true;method=true;}
 if(/^execution$|^commands?$|^команд[ыи]?$/u.test(t)){c.noExecution=true;method=true;}
 if(method)return {negative:true,vague:false};
 // A ban applying to a named subset has no inferred exception. Suppress hints if a separate
 // positive instruction also exists and we cannot prove the two scopes are disjoint.
 const mutation=headChange;
 if(mutation){const o=t.slice(mutation[0].length).trim();
  if(!namedTarget.test(o)&&functionalProperty.test(o))return {negative:true,vague:false};
  if(/\b(?:coderef|quoteddata)\b|[\w-]+\.[\w-]+|[\\/]/u.test(o))return {negative:true,vague:true};
  const bare=o.replace(/^(?:(?:the|any|all)\s+)+/u,'');
  const first=bare.split(/\s+/u).slice(0,2).join(' ');if(exempt.test(first)&&!/^(?:anything|files?\b|код\b)/u.test(bare))return {negative:true,vague:false};
  if(genericTarget.test(o)||!o||/^(?:(?:any|file|code|source) )?(?:changes|edits|modifications)$|^патч (?:к файлам|до файлів)|^it to the (?:files|tree)|^(?:прямых |прямі )?(?:изменений|правок|змін) в (?:файлы|код|коді|файли)/u.test(o))c.noTreeWrites=true;
  return {negative:true,vague:!c.noTreeWrites};
 }
 if(/^(?:(?:code|file) )?(?:edits|changes|modifications)|^(?:изменени|правок|змін)/u.test(t)){c.noTreeWrites=true;return {negative:true,vague:false};}
 if(reverse&&fileWord.test(t))return {negative:true,vague:true};
 return {negative:true,vague:false};
}
function timePreamble(s:string):string{
 // An explicit imperative may follow an owner-authored adjunct: "after inspection, ...",
 // "після огляду модуля виправ ...". Do not mine arbitrary subordinate, quoted or reported actions.
 if(!/^(?:after|following|on completion of|по завершении|по итогам|после|після|за підсумками)\s/u.test(s))return s;
 const tokens=s.split(/\s+/u);const bounded=Math.min(11,tokens.length);
 for(let i=1;i<bounded;i++){
  const head=tokens.slice(0,i).join(' ');if(/(?:^|\s)(?:how|to|if|whether|may|might|can|could|should|would|permitted|allowed|possibly|allow|cannot|not|як|якщо|как|если|чтобы|щоб|можно|можна|можеш|можешь|дозволено|разрешено|можливо|возможно|чи|ли|команд\p{L}*|command|example|пример\p{L}*|приклад\p{L}*|quoteddata)(?=\s|$)/u.test(head))break;
  const tail=tokens.slice(i).join(' ');
  if(!/^(?:after|following)\s+(?:(?:the|a)\s+)?(?:(?:full|complete|thorough|careful|initial)\s+)?(?:inspection|review|analysis|reading|checking|examining|inspecting|verifying|investigation|research|validation)|^(?:после|по завершении|по итогам)\s+(?:(?:полной|тщательной|предварительной|повторной|полного|тщательного|предварительного|повторного)\s+)?(?:проверки|анализа|осмотра|изучения|чтения|исследования|сверки)|^(?:після|за підсумками)\s+(?:(?:повної|ретельної|попередньої|повторної|повного|ретельного|попереднього|повторного)\s+)?(?:перевірки|аналізу|огляду|вивчення|дослідження|читання)/u.test(head))continue;
  if(change.test(tail)||generic.test(tail)||review.test(tail)||neg.test(tail))return tail;
 }return s;
}
function unlead(s:string):string{
 // Owner requests and common sequencing only. "It says to…" and "you may…" are not imperatives.
 for(let i=0;i<4;i++){const v=timePreamble(s).replace(/^(?:(?:please|first|then|next|finally|now|at the end|in the end|actually|directly|пожалуйста|сначала|затем|потом|наконец|в конце|в итоге|в результате|в завершение|при этом|по итогу|именно|непосредственно|всё же|спочатку|потім|далі|нарешті|саме|безпосередньо|насамкінець|наприкінці|будь ласка)\s+|(?:can|could|would|will) you (?:please )?|(?:i (?:need|want)|we need) you to |(?:the task|your task|the goal) is to |(?:можешь|можете|будь добр|прошу|нужно|необходимо|требуется|потрібно|необхідно|прошу вас)\s+)/u,'');if(v===s)break;s=v;}
 return s;
}
const cleanClause=(s:string)=>s.trim().replace(/^(?:[-*#]+\s*|\d+[.)]\s+)/u,'').replace(/[\s.!?:,–—]+$/u,'').trim();
const split=/(\s*[,：:]\s*|\s+[—–]\s+|\s+(?:and then|а затем|а потом|а потім|і потім|але потім|then|but|and|or|nor|но|а|затем|и|или|либо|потім|але|та|і|й|або|чи)\s+)/gu;
// An imperative investigation followed by an actual, narrowly named source edit
// and a separate owner scope reservation describes an ordered change, not merely
// a review. Do not infer a change from "explain what/how to check before fixing",
// optional/conditional phrasing, example text, or an unspecified target.
const otherChangesOnly=/^(?:no other (?:changes?|edits?|modifications?)|никаких других (?:изменений|правок)|жодних інших (?:змін|правок))$/u;
function sequencedReview(s:string):boolean{
 const m=/^(?:investigate|inspect|examine|check|review|analy[sz]e|исследуй(?:те)?|изучи(?:те)?|проверь(?:те)?|проанализируй(?:те)?|досліди(?:те)?|перевір(?:те)?|переглянь(?:те)?|проаналізуй(?:те)?)\s+(.+?)(?:\s*,\s*|\s+)(?:before\s+(?:fixing|repairing|patching|editing|modifying|correcting)|(?:перед|до)\s+(?:исправлени[ея]м?|редактировани[ея]м?|виправленням?|редагуванням?)|прежде чем\s+(?:исправить|починить|отредактировать)|перш ніж\s+(?:виправити|відредагувати))\s+(.+)$/u.exec(s);
 if(!m)return false;
 const context=m[1]!,target=m[2]!;
 if(how.test(context)||condition.test(context)||/(?:^|\s)(?:whether|which|where|who|if|maybe|may|might|could|should|not|never|no|only|just|cannot|can\x27t|don\x27t|possibility|optional|example|sample|quote|phrase|note|command|reported|quoteddata|ли|чи|не|ні|только|лишь|лише|тільки|можно|можна|возможно|можливо|пример\p{L}*|приклад\p{L}*|цитат\p{L}*|фраз\p{L}*|команд\p{L}*|перед|before|прежде|перш)(?=\s|$)/u.test(context))return false;
 // Exactly one explicit code reference or conventional filename, never arbitrary
 // prose, a proposed patch, optional change, or a quoted free-text instruction.
 return /^(?:(?:the|existing|current|source|code|file|существующ\p{L}*|текущ\p{L}*|исходн\p{L}*|файл\p{L}*|наявн\p{L}*|поточн\p{L}*|вихідн\p{L}*)\s+){0,5}(?:coderef|[\p{L}\p{N}_./\\-]+\.[a-z][a-z0-9]{0,7})$/u.test(target.trim());
}
export function classifyIntent(task:string,stage14=false):IntentAssessment{
 const c=empty();
 if(typeof task!=='string'||task.length>128*1024||/[\u202A-\u202E\u2066-\u2069]/u.test(task))return row('unknown','unclassified-input','unspecified','unspecified',c);
 const normalized=task.normalize('NFKC');if(normalized.length>128*1024)return row('unknown','unclassified-input','unspecified','unspecified',c);
 const clean=ownerProse(normalized,stage14);const reserved=clean.text.split(/(?:[\n;]+|[.!?]+(?=\s|$))/u).some(x=>otherChangesOnly.test(cleanClause(x)));let edit=false,possible=false,conditionalEdit=false,read=false,exclusiveRead=false,textOnly=false,permit=false,scopedBan=false,identifiedSource=false,implicitEdit=false,choice=false;
 for(const sentence of clean.text.split(/(?:[\n;]+|[.!?]+(?=\s|$)|\s+(?=(?:without\s+(?:changing|creating|editing|modifying|running|executing|writing|applying)|без\s+(?:изменени[йя]|создания|запуска|редактирования|зміни|змін|створення|запуску|редагування)|не\s+(?:меняя|изменяя|создавая|запуская|редактируя|змінюючи|створюючи|запускаючи|редагуючи))(?=\s|$)))/u)){
  const parts=sentence.split(split);let conditional=false,subordinate=false,previousNeg=false,previousRun=false,dataLabel=false;
  for(let i=0;i<parts.length;i+=2){
   const sep=(parts[i-1]??'').trim(),piece=cleanClause(parts[i]!);if(!piece)continue;
   if(sep===':'||sep==='：'){if(dataLabel)break;}
   dataLabel=meta.test(piece)||/^(?:explain|describe|review|analy[sz]e|inspect|опиши(?:те)?|поясни(?:те)?|объясни(?:те)?|разбери|перевір(?:те)?|опишіть)\s+.*(?:phrase|sample|quotation|quote|message|command|example|note|фраз|реплик|цитат|пример|команд|приклад|вислів)/u.test(piece);
   const weak=/^(?:and|or|nor|и|или|либо|і|й|та|або|чи)$/u.test(sep);
   if(!weak&&sep!==',')subordinate=false;
   const inheritedNeg=previousNeg&&/^(?:or|nor|или|либо|або|чи)$/u.test(sep);
   let s=unlead(piece);const limit=/^(?:only|just|solely|только|лишь|лише|тільки)\s+/u.exec(s);
   if(limit)s=unlead(s.slice(limit[0].length));
   if(permission.test(s)){permit=true;previousNeg=false;previousRun=false;continue;}
   if(condition.test(s))conditional=true;
   const r=restriction(s,inheritedNeg,c);if(inheritedNeg&&previousRun&&commandWord.test(s))c.noExecution=true;previousRun=r.negative&&(runWord.test(s)||inheritedNeg&&previousRun);previousNeg=r.negative;scopedBan||=r.vague;
   if(r.negative)continue;
   if(!dataLabel&&(sourceSignal.test(s)||timePreamble(piece)!==piece&&sourceSignal.test(piece)))identifiedSource=true;
   if(directOnly.test(piece)||directOnly.test(s)){exclusiveRead=true;read=true;if(/untouched|unchanged|read[- ]only|без (?:правок|изменений|змін)/u.test(s))c.noTreeWrites=true;continue;}
   const out=responseTarget.test(s)||propose.test(s)||(adviceObject.test(s)&&!(stage14&&explicitFile(s)))||/(?:\b(?:in|of) (?:this |my |your |the following )(?:email|reply|answer|message|sentence|explanation|post)\b|(?:текст (?:этого|моего|твоего) (?:письма|ответа|сообщения)|текст (?:цього|мого) (?:листа|повідомлення)))/u.test(s);
   if(subordinate&&weak)continue;
   if(/^(?:or|nor|или|либо|або|чи)$/u.test(sep)&&(review.test(s)||change.test(s)||generic.test(s)))choice=true;
   if(out){textOnly=true;read=true;subordinate=true;continue;}
   if(review.test(s)){if(reserved&&i===0&&!limit&&!conditional&&!dataLabel&&sequencedReview(unlead(cleanClause(sentence))))edit=true;read=true;if(limit||/\bonly$/u.test(s))exclusiveRead=true;subordinate=how.test(s)||/^(?:explain|опиши|поясни|объясни)(?:\s+how|\s+как|\s+як)/u.test(s)||/(?:following|следующ|наступн)(?:.*)?(?:request|команд|запрос|поруч)/u.test(s);continue;}
   if(how.test(s)&&/^(?:how|why|what|whether|как|почему|як|чому)(?=\s|$)/u.test(s)){subordinate=true;continue;}
   const m=change.exec(s),g=generic.exec(s);
   const n=nominal.test(piece)&&patchNoun.test(piece)&&codeNoun.test(piece);
   const namedAddition=stage14&&/^add\s+(?:[\w-]+\s+){1,8}(?:in|to)\s+(?:coderef|[\w./-]+\.[a-z]{1,8})$/u.test(s);
   let request=namedAddition||!!m||!!g&&(patchNoun.test(s)||/^(?:add|remove)\s+(?:a |the )?(?:method|function|branch|check|parameter|handler|case|field)\b/u.test(s))||n;
   if(request){const object=m?s.slice(m[0].length).trim():g?s.slice(g[0].length).trim():s;if(unclearObject.test(object)){possible=true;request=false;}}
   if(request){
    if(/^(?:change|switch) (?:the )?(?:working )?directory\b|^смени (?:рабочий )?каталог/u.test(s)){possible=true;continue;}
    if(conditional)conditionalEdit=true;else if(sourceSignal.test(s)||stage14&&explicitFile(s)||n||!!g&&patchNoun.test(s))edit=true;else implicitEdit=true;
   }
  }
 }
 if(implicitEdit){if(identifiedSource)edit=true;else possible=true;}
 if(choice&&(edit||possible||conditionalEdit))return row('unknown','conditional-change','unspecified','unspecified',c);
 if(clean.uncertain)return row('unknown','unclassified-input','unspecified','unspecified',c);
 if((edit||conditionalEdit)&&(c.noTreeWrites||scopedBan||exclusiveRead||textOnly))return row('unknown','conflicting-requests','unspecified','unspecified',c);
 if(edit)return row('change','explicit-tree-change','tree-change','existing-code',c);
 if(c.noTreeWrites||scopedBan)return row('read-only','tree-write-prohibited',textOnly?'text-patch':'inspect',textOnly?'response':'unspecified',c);
 if(textOnly)return row('read-only','response-only','text-patch','response',c);
 if(conditionalEdit)return row('unknown','conditional-change','unspecified','unspecified',c);
 if(read||exclusiveRead)return row('read-only','review-request','inspect','unspecified',c);
 if(possible)return row('unknown','unspecified-target','unspecified','unspecified',c);
 return row('unknown',permit?'permission-only':'no-direct-request','unspecified','unspecified',c);
}
