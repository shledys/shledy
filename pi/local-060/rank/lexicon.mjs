// Bilingual, project-agnostic lexical resources for the rank module.
// Pure data + pure string helpers. No I/O, no environment access.

export const MAX_TASK_CHARS = 20000;
export const MAX_QUERY_RAW = 120;
export const MAX_QUERY_CONCEPTS = 48;

// Function words, change-request filler and language keywords that should not
// drive ranking. Code-significant words (reset, clear, handler, on, once, get,
// set, state, error, update, ...) are deliberately kept out of this list.
const STOPWORD_LIST = [
  // English function words / filler
  'a','an','the','and','or','but','if','then','else','for','of','to','in','at','by','with','from','as',
  'is','are','was','were','be','been','being','am','do','does','did','done','have','has','had','having',
  'this','that','these','those','it','its','itself','they','them','their','we','us','our','you','your',
  'he','she','him','her','his','i','me','my','not','no','yes','so','such','than','too','very','can',
  'could','will','would','shall','should','may','might','must','into','onto','about','over','under',
  'after','before','between','during','without','within','while','when','where','which','who','whom',
  'whose','what','why','how','all','any','both','each','few','more','most','other','some','only','own',
  'same','just','also','on','please','fix','fixes','fixed','fixing','bug','bugs','issue','issues','help',
  'need','needs','want','wants','let','lets','there','here','up','out','off','down','again',
  // Russian function words + meta verbs
  'и','в','во','не','что','он','на','я','с','со','как','а','то','все','всё','она','так','его','но',
  'да','ты','к','у','же','вы','за','бы','по','только','ее','её','мне','было','вот','от','меня','еще',
  'ещё','нет','о','об','из','ему','теперь','когда','даже','ну','вдруг','ли','если','уже','или','ни',
  'быть','был','была','были','него','до','вас','нибудь','опять','уж','вам','ведь','там','потом','себя',
  'ничего','ей','может','они','тут','где','надо','ней','для','мы','тебя','их','чем','сам','сама','сами',
  'чтоб','чтобы','без','будто','чего','раз','тоже','себе','под','будет','будут','ж','тогда','кто','этот',
  'эта','это','эти','того','потому','этого','какой','какая','какие','каком','какую','совсем','ним','них',
  'здесь','будешь','нужно','нужен','нужна','нужны','можно','должен','должна','должны','пожалуйста',
  'исправь','исправить','почини','починить','сделай','сделать','проблема','проблему','чтобы','при','про',
  // Code keywords shared across the supported languages
  'if','else','elif','for','while','do','switch','case','default','break','continue','return','yield',
  'await','async','function','func','def','fn','class','struct','enum','interface','trait','type',
  'impl','union','mod','use','crate','pub','private','protected','public','static','const','let','var',
  'val','mut','ref','move','match','loop','in','of','is','as','not','and','or','true','false','null',
  'none','nil','undefined','self','this','super','cls','new','delete','typeof','instanceof','void',
  'int','float','bool','boolean','string','str','number','any','unknown','never','object','try','catch',
  'except','finally','raise','throw','throws','with','import','export','from','package','extends',
  'implements','abstract','final','override','virtual','readonly','declare','namespace','module',
  'require','extern','unsafe','where','dyn','sizeof','signal','attribute','using','typedef','template',
  'typename','inline','explicit','friend','operator','auto','register','volatile','signed','unsigned',
  'short','long','double','char','byte','boolean','goto','assert','pass','global','nonlocal','lambda',
  'del','print','echo','then','end','begin','rescue','ensure','unless','until','and','or','not','is',
];
export const STOPWORDS = new Set(STOPWORD_LIST);

export const KEYWORDS = new Set([
  'if','else','elif','for','while','do','switch','case','default','break','continue','return','yield',
  'await','async','function','func','def','fn','class','struct','enum','interface','trait','impl',
  'union','mod','use','crate','pub','private','protected','public','static','const','let','var','val',
  'mut','ref','move','match','loop','in','of','is','as','not','and','or','true','false','null','none',
  'nil','undefined','self','this','super','cls','new','delete','typeof','instanceof','void','int',
  'float','bool','boolean','string','str','number','any','unknown','never','object','try','catch',
  'except','finally','raise','throw','throws','with','import','export','from','package','extends',
  'implements','abstract','final','override','virtual','readonly','declare','namespace','module',
  'require','extern','unsafe','where','dyn','sizeof','signal','pass','global','nonlocal','lambda','del',
  'assert','goto','type','yield','template','typename','inline','using','typedef','unsigned','signed',
  'friend','explicit','auto','register','volatile','short','long','double','char','byte','attribute',
]);

// Generic emitter / holder names that should not be treated as Godot-style
// signal identifiers when they appear on the left of .connect()/.emit().
export const GENERIC_RECEIVERS = new Set([
  'self','this','super','cls','node','event','events','bus','signal','signals','manager','emitter',
  'emitters','obj','object','target','source','it','that','window','document','console','process',
  'global','globalthis','app','root','parent','system','game','handler','handlers','listener',
  'listeners',
]);

// Method names that subscribe a handler to an event/signal.
export const SUBSCRIBE_METHODS = new Set([
  'connect','on','once','addEventListener','add_listener','subscribe','bind','listen','listenTo',
]);
export const EMIT_STRING_METHODS = new Set([
  'emit','emit_signal','dispatchEvent','dispatch','publish','broadcast','trigger','notify','fire',
]);

const EN_ALIASES = new Map([
  ['cleanup', ['clean','clear','clean_up']],
  ['teardown', ['destroy','dispose','shutdown','close']],
  ['shutdown', ['stop','close','dispose','teardown']],
  ['initialize', ['init','setup']],
  ['initialise', ['init','setup']],
  ['initialization', ['init','initialize']],
  ['init', ['initialize','setup']],
  ['dispose', ['destroy','release','free','close','cleanup']],
  ['destroy', ['dispose','free','destroy']],
  ['release', ['free','dispose']],
  ['remove', ['delete','clear','erase']],
  ['delete', ['remove','erase']],
  ['erase', ['delete','remove','clear']],
  ['clear', ['reset','clean','cleanup']],
  ['reset', ['clear','restore']],
  ['kill', ['destroy','die','death']],
  ['spawn', ['create','instantiate','spawn']],
  ['reconnect', ['connect','rebind','resubscribe']],
  ['disconnect', ['unsubscribe','off','detach']],
  ['unsubscribe', ['disconnect','off','detach']],
  ['subscribe', ['connect','on','listen','register']],
  ['handler', ['handle','callback','listener']],
  ['callback', ['call','handle','handler']],
  ['listener', ['listen','handle','handler']],
  ['duplicate', ['dup','copy','repeat']],
  ['duplicated', ['duplicate','dup','copy']],
  ['repeated', ['repeat','again']],
  ['reentrant', ['reenter','reentry','again']],
  ['subscriber', ['subscribe','handler','listener']],
  ['subscription', ['subscribe','connect','on']],
  ['unsubscribed', ['unsubscribe','disconnect']],
  ['connected', ['connect','connected','bound']],
  ['disconnected', ['disconnect','detached']],
  ['cleanup', ['clean','up','clear']],
  ['called', ['call']],
  ['caller', ['call']],
  ['callee', ['call']],
  ['lifecycle', ['life','cycle','ready','init','dispose']],
]);

// Russian stem prefix -> English code terms. Longest matching prefix wins so
// that e.g. "переподключить" prefers reconnect over connect. General
// programming vocabulary only; no project names.
const RU_LEXICON = [
  ['переподключ', ['reconnect','rebind','resubscribe','connect']],
  ['перезапуск', ['restart','reload','reset']],
  ['перезапус', ['restart','reload','reset']],
  ['инициализац', ['init','initialize','setup']],
  ['инициализир', ['init','initialize','setup']],
  ['деинициализ', ['dispose','cleanup','shutdown','teardown']],
  ['сериализац', ['serialize','serializer']],
  ['десериализ', ['deserialize']],
  ['подключен', ['connect','connected','subscribe','attach']],
  ['подключит', ['connect','subscribe','attach']],
  ['подключ', ['connect','subscribe','bind','attach','register','listener']],
  ['отключен', ['disconnect','disconnected','unsubscribe','off']],
  ['отключит', ['disconnect','unsubscribe','detach']],
  ['отключ', ['disconnect','unsubscribe','detach','off']],
  ['подписк', ['subscribe','subscription','connect']],
  ['подписат', ['subscribe','connect']],
  ['подпис', ['subscribe','connect','listener']],
  ['отписк', ['unsubscribe','disconnect']],
  ['отписат', ['unsubscribe','disconnect']],
  ['обработчик', ['handler','callback','listener','handle']],
  ['обработк', ['handle','process','handler']],
  ['обработат', ['handle','process']],
  ['сигнал', ['signal','event','emit']],
  ['событи', ['event','signal','emit']],
  ['событ', ['event','signal']],
  ['эмит', ['emit','signal','event']],
  ['испуск', ['emit','emit_signal','signal']],
  ['вызывающ', ['caller','call']],
  ['вызываем', ['callee','call']],
  ['вызов', ['call','invoke','dispatch']],
  ['вызват', ['call','invoke']],
  ['вызван', ['call','invoke','called']],
  ['вызыва', ['call','invoke']],
  ['колбэк', ['callback','handler']],
  ['колбек', ['callback','handler']],
  ['дубликат', ['duplicate','dup','copy']],
  ['дублир', ['duplicate','dup','repeat']],
  ['дублик', ['duplicate','dup']],
  ['дубл', ['duplicate','dup']],
  ['повторн', ['repeated','repeat','again','reentrant']],
  ['повторя', ['repeat','duplicate','reentrant']],
  ['повтор', ['repeat','again']],
  ['одновремен', ['concurrent','simultaneous','once']],
  ['многократ', ['multiple','repeat']],
  ['счётчик', ['counter','count']],
  ['счетчик', ['counter','count']],
  ['состояни', ['state','status']],
  ['состоян', ['state','status']],
  ['жизненн', ['lifecycle','life']],
  ['жизн', ['life','alive','live']],
  ['сброс', ['reset','clear','cleanup','restore']],
  ['сбрас', ['reset','clear']],
  ['сброш', ['reset','cleared']],
  ['очистк', ['cleanup','clear','clean']],
  ['очист', ['clear','cleanup','clean','purge']],
  ['очищ', ['clear','cleanup','clean','purge']],
  ['освобожд', ['release','free','dispose']],
  ['освобод', ['release','free','dispose']],
  ['удален', ['remove','delete','delete','destroy']],
  ['удалит', ['remove','delete','destroy']],
  ['удаля', ['remove','delete']],
  ['удал', ['remove','delete','destroy']],
  ['уничтож', ['destroy','dispose','free']],
  ['уничтожен', ['destroy','destroyed','dead']],
  ['освобод', ['release','free']],
  ['завершен', ['finish','complete','done','close']],
  ['заверш', ['finish','complete','done','close','end']],
  ['закры', ['close','shutdown','dispose']],
  ['останов', ['stop','shutdown','dispose']],
  ['останавл', ['stop','cancel']],
  ['остановит', ['stop','shutdown']],
  ['запуск', ['start','run','launch','init']],
  ['запуст', ['start','run','launch']],
  ['старт', ['start','begin','init']],
  ['стоп', ['stop']],
  ['отмен', ['cancel','abort','dispose']],
  ['ожидан', ['wait','await','pending']],
  ['ждать', ['wait','await']],
  ['таймер', ['timer','timeout','deferred']],
  ['задержк', ['delay','timeout','deferred']],
  ['отложен', ['deferred','delay','pending']],
  ['асинхрон', ['async','deferred']],
  ['синхрон', ['sync','synchronous']],
  ['устаревш', ['stale','old','previous']],
  ['устарел', ['stale','old']],
  ['предыдущ', ['previous','prev','last']],
  ['предыд', ['previous','prev']],
  ['текущ', ['current','active']],
  ['активн', ['active','enabled','enable']],
  ['неактивн', ['inactive','disabled','disable']],
  ['активир', ['activate','enable','trigger']],
  ['деактивир', ['deactivate','disable']],
  ['включ', ['enable','on','include','connect']],
  ['выключ', ['disable','off','disconnect']],
  ['переключ', ['toggle','switch']],
  ['обнов', ['update','refresh','reload']],
  ['сохран', ['save','store','persist']],
  ['загруз', ['load','fetch','read']],
  ['выгруз', ['unload','save']],
  ['создан', ['create','new','make']],
  ['создав', ['create','new']],
  ['созда', ['create','new','make']],
  ['проверк', ['check','validate','verify']],
  ['провер', ['check','validate','verify']],
  ['валидац', ['validate','validation','check']],
  ['поиск', ['find','search','lookup']],
  ['найти', ['find','search','lookup']],
  ['искать', ['find','search']],
  ['поиск', ['search','find']],
  ['регистрац', ['register','registration','subscribe']],
  ['зарегистр', ['register','subscribe']],
  ['регистрир', ['register','subscribe']],
  ['реестр', ['registry','register','catalog']],
  ['регистр', ['register','registry']],
  ['менеджер', ['manager','controller','service']],
  ['управлен', ['manager','controller','control','handle']],
  ['управля', ['manage','control','handle']],
  ['контроллер', ['controller','control']],
  ['контрол', ['control','controller','check']],
  ['хранилищ', ['store','storage','repository','cache']],
  ['репозитор', ['repository','repo','store']],
  ['сервис', ['service']],
  ['компонент', ['component']],
  ['систем', ['system']],
  ['модул', ['module','mod']],
  ['кэш', ['cache','cached']],
  ['кеш', ['cache','cached']],
  ['очеред', ['queue','pending']],
  ['буфер', ['buffer','queue']],
  ['список', ['list','array']],
  ['массив', ['array','list']],
  ['словар', ['dict','dictionary','map']],
  ['карт', ['map','card']],
  ['ключ', ['key']],
  ['значен', ['value','val']],
  ['результат', ['result','return']],
  ['ответ', ['response','reply','answer','result']],
  ['запрос', ['request','query','fetch']],
  ['ошибк', ['error','err','fail','catch']],
  ['исключен', ['exception','error','throw']],
  ['предупрежд', ['warn','warning']],
  ['лог', ['log','logger']],
  ['логир', ['log','logger']],
  ['соединен', ['connection','connect']],
  ['сетев', ['network','net']],
  ['сеть', ['network','net']],
  ['сокет', ['socket','sock']],
  ['клиент', ['client']],
  ['сервер', ['server']],
  ['поток', ['stream','thread','flow']],
  ['файл', ['file']],
  ['пут', ['path']],
  ['адрес', ['address','addr']],
  ['ссылк', ['link','ref','reference']],
  ['указател', ['pointer','ptr','ref']],
  ['объект', ['object','obj']],
  ['класс', ['class','type']],
  ['метод', ['method','func','function']],
  ['функц', ['function','func','fn']],
  ['параметр', ['param','argument','arg']],
  ['аргумент', ['arg','argument','param']],
  ['переменн', ['variable','var']],
  ['пол', ['field','property','member']],
  ['свойств', ['property','prop','attr']],
  ['получ', ['get','fetch','receive','receiver']],
  ['получа', ['get','receive']],
  ['отправ', ['send','emit','dispatch','post']],
  ['посыл', ['send','emit']],
  ['позиц', ['position','pos']],
  ['скорост', ['speed','velocity']],
  ['направлен', ['direction','dir']],
  ['движен', ['move','movement','motion']],
  ['ресурс', ['resource']],
  ['предмет', ['item']],
  ['инвентар', ['inventory']],
  ['оруж', ['weapon']],
  ['пул', ['bullet','projectile']],
  ['стрельб', ['shoot','fire','projectile']],
  ['выстрел', ['shoot','fire','projectile']],
  ['спавн', ['spawn']],
  ['появлен', ['spawn','appear']],
  ['смерт', ['die','death','dead','kill']],
  ['умира', ['die','dead']],
  ['умер', ['die','dead']],
  ['урон', ['damage','hurt','hit']],
  ['поврежден', ['damage','hurt','hit']],
  ['здоров', ['health','hp']],
  ['игрок', ['player']],
  ['враг', ['enemy','mob']],
  ['противник', ['enemy']],
  ['уровен', ['level','stage','scene']],
  ['уровн', ['level','stage']],
  ['сцен', ['scene','level']],
  ['узел', ['node']],
  ['мир', ['world']],
  ['бой', ['combat','battle','fight']],
  ['сражен', ['combat','battle']],
  ['двер', ['door']],
  ['меню', ['menu']],
  ['окно', ['window']],
  ['окн', ['window']],
  ['кнопк', ['button']],
  ['нажат', ['pressed','press','click']],
  ['нажал', ['pressed','press']],
  ['клик', ['click','pressed']],
  ['текст', ['text','label']],
  ['надпис', ['label','text','caption']],
  ['звук', ['sound','audio']],
  ['музык', ['music','audio']],
  ['анимац', ['animation','anim','animate']],
  ['кадр', ['frame','tick']],
  ['конфиг', ['config','configuration','settings']],
  ['конфигурац', ['configuration','config']],
  ['настройк', ['settings','config','options']],
  ['параметр', ['param','parameter','option']],
  ['данн', ['data']],
  ['информац', ['info','information','data']],
  ['статус', ['status','state']],
  ['флаг', ['flag']],
  ['счет', ['count','score']],
  ['счёт', ['count','score']],
  ['числ', ['count','number','num']],
  ['размер', ['size','length']],
  ['длин', ['length','len','long']],
  ['индекс', ['index','idx']],
  ['максим', ['max','maximum']],
  ['миним', ['min','minimum']],
  ['итог', ['total','sum','result']],
  ['сумм', ['sum','total']],
  ['средн', ['average','avg','mean']],
  ['границ', ['bound','bounds','limit']],
  ['диапазон', ['range']],
  ['интервал', ['interval','range','timeout']],
  ['шаг', ['step','tick']],
  ['цикл', ['cycle','loop','frame']],
  ['услови', ['condition','if']],
  ['правил', ['rule','right','correct']],
  ['порядок', ['order','sequence']],
  ['последовательн', ['sequence','sequential','order']],
  ['зависимост', ['dependency','depend']],
  ['связ', ['link','bind','connection']],
  ['групп', ['group','grouped']],
  ['команд', ['command','team']],
  ['действ', ['action','act']],
  ['операц', ['operation','op']],
  ['задач', ['task','job']],
  ['работ', ['work','job','task']],
  ['процесс', ['process']],
  ['поток', ['thread','stream']],
  ['памят', ['memory','mem']],
  ['времен', ['time','temp']],
  ['дат', ['date']],
  ['строк', ['string','line','row']],
  ['символ', ['char','character']],
  ['букв', ['letter','char']],
  ['слов', ['word','term']],
  ['имен', ['name']],
  ['назван', ['name','title']],
  ['заголов', ['title','header']],
  ['версия', ['version','ver']],
  ['содержим', ['content','contains']],
  ['элемент', ['element','item']],
  ['коллекц', ['collection','list']],
  ['набор', ['set','collection']],
  ['выбор', ['select','choice','pick']],
  ['выбран', ['select','selected','chosen']],
  ['описан', ['describe','description']],
  ['определен', ['define','definition','determine']],
  ['объявлен', ['declare','declaration']],
  ['использован', ['use','usage']],
  ['примен', ['apply','use']],
  ['изменен', ['change','modify','edit']],
  ['модификац', ['modify','modification']],
  ['преобразован', ['convert','transform']],
  ['формат', ['format']],
  ['парс', ['parse','parser']],
  ['разбор', ['parse','parser','analysis']],
  ['сравнен', ['compare','equal']],
  ['совпад', ['match','match']],
  ['поиск', ['search','find']],
  ['сортиров', ['sort','order']],
  ['фильтр', ['filter']],
  ['огранич', ['limit','clamp','bound']],
  ['блокир', ['lock','block']],
  ['замок', ['lock']],
  ['блок', ['block']],
  ['синхрониз', ['sync','synchronize']],
  ['ожидаем', ['pending','expect']],
  ['готов', ['ready','done']],
  ['готовност', ['ready']],
  ['вход', ['enter','input','login']],
  ['выход', ['exit','leave','output']],
  ['вход', ['enter','init']],
  ['шлюз', ['gateway','gate']],
  ['мост', ['bridge']],
  ['канал', ['channel']],
  ['подписчик', ['subscriber','listener','handler']],
  ['издател', ['publisher','emitter']],
  ['источник', ['source']],
  ['приемник', ['receiver','sink','target']],
  ['цель', ['target','goal']],
  ['владел', ['owner','holder']],
  ['влад', ['own','owner']],
  ['экземпляр', ['instance']],
  ['одиночн', ['single','singleton','once']],
  ['единств', ['only','single','unique']],
  ['уникальн', ['unique']],
  ['различн', ['different','distinct']],
  ['общий', ['shared','common','global']],
  ['глобальн', ['global']],
  ['локальн', ['local']],
  ['временн', ['temporary','temp']],
  ['постоянн', ['permanent','persistent','const']],
  ['безопасн', ['safe','safety']],
  ['защит', ['protect','guard','defend']],
  ['охран', ['guard','protect']],
  ['провер', ['check','guard','verify']],
  ['услов', ['condition','guard']],
  ['повторн', ['repeated','reentrant','again']],
  ['повтор', ['repeat','again']],
  ['лишн', ['extra','unnecessary','unused']],
  ['ненужн', ['unnecessary','unused']],
  ['неиспользуем', ['unused']],
  ['пуст', ['empty','null','none']],
  ['нулев', ['zero','null','nil']],
  ['неопределен', ['undefined','unknown']],
  ['отсутств', ['missing','absent']],
  ['недостающ', ['missing']],
  ['оставш', ['remaining','left']],
  ['остаток', ['remaining','left','rest']],
  ['дополнительн', ['extra','additional','more']],
  ['нескольк', ['multiple','many','several']],
  ['один', ['one','single','once']],
  ['перв', ['first','initial']],
  ['последн', ['last','final']],
  ['следующ', ['next','following']],
  ['предыдущ', ['previous','prev']],
  ['нов', ['new']],
  ['старый', ['old']],
  ['стар', ['old']],
  ['текущ', ['current']],
  ['правильн', ['correct','right','valid']],
  ['корректн', ['correct','valid']],
  ['неправильн', ['wrong','invalid','incorrect']],
  ['некорректн', ['invalid','wrong']],
];
RU_LEXICON.sort((a, b) => b[0].length - a[0].length);

// Noun/adjective/participle endings; infinitive "-ть" and reflexive "-ться"
// are handled first so verbs keep a recognizable prefix ("закрыть" -> "закры",
// "сбросить" -> "сброси") that prefix-matches the lexicon.
const RU_ENDINGS = [
  'иями','ями','ами','ого','его','ому','ему','ыми','ими','ией','иях','ения','ания','ением','анием',
  'ях','ах','ов','ев','ей','ой','ом','ем','ам','ям','ую','юю','ая','яя','ое','ее','ые','ие','ый',
  'ий','ых','их','им','ым','ает','яет','ует','еет','ают','яют','уют','еют','ешь','ишь','аем','яем',
  'ите','ете','ила','ило','или','ало','али','яли','ион','ии','ию','ия','ью','ья','ье','ьи',
  'у','ю','а','я','о','е','ы','и','ь','й',
];

function stripRuEnding(word) {
  if (word.length > 5 && word.endsWith('ться')) return word.slice(0, -4);
  if (word.length > 5 && word.endsWith('тся')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ть')) return word.slice(0, -2);
  for (const end of RU_ENDINGS) {
    if (word.length - end.length >= 3 && word.endsWith(end)) return word.slice(0, -end.length);
  }
  return word;
}

export function ruLemma(word) {
  if (!word) return '';
  let w = word.toLowerCase();
  if (w.includes('ё')) w = w.replace(/ё/g, 'е');
  // Strip once; the lexicon prefixes are already stem-like.
  return stripRuEnding(w);
}

function dedupeConsonant(base) {
  if (base.length >= 3) {
    const last = base[base.length - 1];
    const prev = base[base.length - 2];
    if (last === prev && /[bcdfghjklmnpqrstvwxz]/.test(last)) return base.slice(0, -1);
  }
  return base;
}

// Generate a small set of English stem keys for a lowercase word. Both query
// and document terms run through this function and match on key intersection.
export function enKeys(word) {
  const out = new Set();
  const add = (v) => { if (typeof v === 'string' && v.length >= 2) out.add(v); };
  add(word);
  let s = word;
  if (s.length > 4 && s.endsWith('ies')) { s = s.slice(0, -3) + 'y'; add(s); }
  else if (s.length > 4 && s.endsWith('es') && /(?:s|x|z|ch|sh)es$/.test(s)) { s = s.slice(0, -2); add(s); }
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) { s = s.slice(0, -1); add(s); }

  const bases = new Set([word, s]);
  for (const b of [...bases]) {
    if (b.length > 7 && (b.endsWith('ization') || b.endsWith('isation'))) {
      add(b.slice(0, -7) + 'ize');
    }
    if (b.length > 7 && b.endsWith('ation')) add(b.slice(0, -5) + 'ate');
    if (b.length > 6 && b.endsWith('ition')) add(b.slice(0, -5) + 'ite');
    if (b.length > 6 && b.endsWith('tion')) add(b.slice(0, -3));
    if (b.length > 6 && b.endsWith('ment')) add(b.slice(0, -4));
    if (b.length > 6 && b.endsWith('ness')) add(b.slice(0, -4));
    if (b.length > 5 && b.endsWith('ly')) add(b.slice(0, -2));
    if (b.length > 5 && b.endsWith('ing')) {
      const base = b.slice(0, -3);
      add(base);
      const d = dedupeConsonant(base);
      add(d);
      add(d + 'e');
    }
    if (b.length > 4 && b.endsWith('ed')) {
      const base = b.slice(0, -2);
      add(base);
      const d = dedupeConsonant(base);
      add(d);
      add(d + 'e');
    }
  }
  return [...out].slice(0, 6);
}

// Keys used to compare a raw lowercase term against query concepts.
export function termKeys(word) {
  if (typeof word !== 'string' || !word) return [];
  if (/^[a-z][a-z0-9]*$/.test(word)) {
    const keys = enKeys(word);
    const out = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) out[i] = 'e:' + keys[i];
    return out;
  }
  if (/^[а-яе]+$/.test(word)) return ['r:' + ruLemma(word)];
  return ['x:' + word];
}

// Split an identifier or phrase into lowercase subwords on separators, camel
// humps, acronym boundaries and digit runs. Pure digits are dropped.
export function splitIdentifier(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  const out = [];
  const parts = raw.split(/[^\p{L}\p{N}]+/u);
  for (const part of parts) {
    if (!part) continue;
    if (part.length <= 64 && !/[A-Z]/.test(part)) {
      out.push(part.toLowerCase());
      continue;
    }
    let cur = '';
    for (let i = 0; i < part.length; i++) {
      const ch = part[i];
      if (cur && ch >= 'A' && ch <= 'Z') {
        const prev = part[i - 1];
        const next = part[i + 1];
        if ((prev >= 'a' && prev <= 'z') || (prev >= '0' && prev <= '9') ||
            (next && next >= 'a' && next <= 'z')) {
          out.push(cur);
          cur = ch;
          continue;
        }
      }
      cur += ch;
    }
    if (cur) out.push(cur);
  }
  const res = [];
  for (const w of out) {
    const low = w.toLowerCase();
    if (!low || /^\d+$/.test(low)) continue;
    if (low.length > 64) continue;
    res.push(low);
  }
  return res;
}

function russianSynonyms(stem) {
  for (const [prefix, terms] of RU_LEXICON) {
    if (stem.startsWith(prefix)) return terms;
  }
  return null;
}

const RESET_KEYS = new Set([
  'e:reset','e:clear','e:cleanup','e:clean','e:dispose','e:destroy','e:release','e:shutdown',
  'e:teardown','e:wipe','e:purge','e:flush','e:restore','e:init','e:initialize','e:initialise',
  'e:ready','e:free','e:remove','e:delete','e:unsubscribe','e:disconnect',
]);

// Build weighted query concepts with per-token provenance from untrusted task
// text. tokenRoles[tid] records which concepts correspond to the full token
// (fullCi), its identifier subwords (subCis) and explicit bilingual/programming
// synonyms (synCis); confidence logic uses this to distinguish real matches
// from partial sub-token coincidences.
export function buildQuery(task) {
  const result = { concepts: [], hasReset: false, mass: 0, tokenCount: 0, tokenRoles: [] };
  if (typeof task !== 'string' || !task) return result;
  const text = task.length > MAX_TASK_CHARS ? task.slice(0, MAX_TASK_CHARS) : task;

  // Scan raw tokens (letters/digits/_/$). Keeps original case for camel splitting.
  const counts = new Map();
  const order = [];
  let i = 0;
  const n = text.length;
  let rawSeen = 0;
  while (i < n && rawSeen < MAX_QUERY_RAW) {
    const c = text.charCodeAt(i);
    const starts = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
      c === 95 || c === 36 || c > 127;
    if (!starts) { i++; continue; }
    let j = i + 1;
    while (j < n) {
      const d = text.charCodeAt(j);
      if ((d >= 48 && d <= 57) || (d >= 65 && d <= 90) || (d >= 97 && d <= 122) ||
          d === 95 || d === 36 || d > 127) j++;
      else break;
    }
    let tok = text.slice(i, j);
    i = j;
    if (tok.length > 64) tok = tok.slice(0, 64);
    const low = tok.toLowerCase();
    if (rawSeen >= MAX_QUERY_RAW) break;
    rawSeen++;
    if (/^\d+$/.test(low)) continue;
    if (low.length < 2) continue;
    const prev = counts.get(tok);
    if (prev === undefined) { counts.set(tok, 1); order.push(tok); }
    else if (prev < 5) counts.set(tok, prev + 1);
  }

  // Meaningful tokens (stopwords/digits/one-char tokens removed). Each token
  // keeps its own weight and role records.
  const tokens = [];
  for (const tok of order) {
    const low = tok.toLowerCase();
    if (low.length < 2 || /^\d+$/.test(low) || STOPWORDS.has(low)) continue;
    const count = counts.get(tok) || 1;
    tokens.push({
      raw: tok,
      low,
      weight: Math.min(1.6, 1 + 0.15 * (count - 1)),
      subWords: [],
      synWords: new Set(),
    });
  }
  const T = tokens.length;
  result.tokenCount = T;
  if (!T) return result;

  const concepts = [];
  const conceptByKey = new Map();
  const addConcept = (word, weight) => {
    if (concepts.length >= MAX_QUERY_CONCEPTS) return;
    if (typeof word !== 'string' || word.length < 2 || word.length > 64) return;
    if (/^\d+$/.test(word) || STOPWORDS.has(word)) return;
    const keys = termKeys(word);
    if (!keys.length) return;
    let existing = null;
    for (const k of keys) {
      const ci = conceptByKey.get(k);
      if (ci !== undefined) { existing = concepts[ci]; break; }
    }
    if (existing) {
      for (const k of keys) {
        if (!existing.keys.has(k)) { existing.keys.add(k); conceptByKey.set(k, existing.idx); }
      }
      if (weight > existing.weight) existing.weight = Math.min(1.8, weight);
      return;
    }
    const idx = concepts.length;
    const concept = { idx, keys: new Set(keys), weight: Math.min(1.8, weight) };
    concepts.push(concept);
    for (const k of keys) conceptByKey.set(k, idx);
  };

  // Pass 1: direct full token + identifier subwords (highest priority).
  const direct = [];
  for (let tid = 0; tid < T; tid++) {
    const token = tokens[tid];
    const low = token.low;
    const w = token.weight;
    direct.push([low, w]);
    const subwords = splitIdentifier(token.raw);
    const subs = [];
    for (const sw of subwords) {
      if (sw === low || sw.length < 2 || sw.length > 64 || STOPWORDS.has(sw) || /^\d+$/.test(sw)) continue;
      if (subs.includes(sw)) continue;
      subs.push(sw);
      direct.push([sw, w * 0.88]);
    }
    token.subWords = subs;
  }
  for (const [word, weight] of direct) {
    if (concepts.length >= 32) break;
    addConcept(word, weight);
  }

  // Pass 2: bilingual/programming synonym expansion (lower priority).
  for (let tid = 0; tid < T; tid++) {
    if (concepts.length >= MAX_QUERY_CONCEPTS) break;
    const token = tokens[tid];
    const baseW = token.weight;
    const words = splitIdentifier(token.raw);
    if (!words.length) words.push(token.low);
    for (const sw of words) {
      if (STOPWORDS.has(sw) || sw.length < 2) continue;
      if (/^[а-яе]+$/.test(sw)) {
        const stem = ruLemma(sw);
        const terms = russianSynonyms(stem);
        if (terms) {
          for (let ti = 0; ti < terms.length; ti++) {
            const t = terms[ti];
            addConcept(t, baseW * 0.62 * (1 - Math.min(ti, 4) * 0.07));
            token.synWords.add(t);
          }
        }
      } else {
        const alias = EN_ALIASES.get(sw);
        if (alias) {
          for (const t of alias) {
            addConcept(t, baseW * 0.55);
            token.synWords.add(t);
          }
        }
      }
    }
  }

  const conceptForWord = (word) => {
    const keys = termKeys(word);
    for (let i = 0; i < keys.length; i++) {
      const ci = conceptByKey.get(keys[i]);
      if (ci !== undefined) return ci;
    }
    return -1;
  };
  const tokenRoles = new Array(T);
  for (let tid = 0; tid < T; tid++) {
    const token = tokens[tid];
    const fullCi = conceptForWord(token.low);
    const subCis = [];
    for (const sw of token.subWords) {
      const ci = conceptForWord(sw);
      if (ci >= 0 && !subCis.includes(ci)) subCis.push(ci);
    }
    const synCis = [];
    for (const t of token.synWords) {
      const ci = conceptForWord(t);
      if (ci >= 0 && !synCis.includes(ci)) synCis.push(ci);
    }
    tokenRoles[tid] = { fullCi, subCis, synCis };
  }

  result.concepts = concepts;
  result.tokenRoles = tokenRoles;
  for (const c of concepts) {
    result.mass += c.weight;
    if (!result.hasReset) {
      for (const k of c.keys) {
        if (RESET_KEYS.has(k)) { result.hasReset = true; break; }
      }
    }
  }
  return result;
}

// True when a definition symbol looks like reset/cleanup/lifecycle code.
const LIFECYCLE_WORDS = new Set([
  'reset','clear','cleanup','clean','dispose','teardown','shutdown','destroy','release','free',
  'init','initialize','initialise','ready','restart','reload','close','purge','wipe','flush',
  'enter','exit','setup','unload',
]);
export function isResetLikeSymbol(symbol, subwords) {
  if (!symbol) return false;
  for (const w of subwords || []) if (LIFECYCLE_WORDS.has(w)) return true;
  return false;
}
