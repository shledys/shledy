// Small, explicit RU -> EN programming / UI / game vocabulary. Only used at
// query time. No project paths, identifiers or benchmark data are consulted.
const glossary = new Map<string,string[]>();
for (const row of [
  'поиск search find', 'найти find', 'фильтр filter', 'сортир sort', 'цвет color', 'цен price',
  'кноп button', 'панел panel', 'экран screen', 'видим visible visibility', 'скры hide hidden',
  'обнов update refresh', 'нажат press click', 'выбор select', 'загруз load', 'сохран save',
  'спис list', 'поле field', 'форм form', 'меню menu', 'интерфейс ui', 'текст text', 'шрифт font',
  'данн data', 'пользоват user', 'вход login input', 'доступ access', 'права permission',
  'статус status', 'ошиб error', 'сообщен message', 'заказ order', 'оплат payment pay',
  'событ event', 'сигнал signal', 'обработ handler handle', 'ответ response', 'запрос request',
  'отмен cancel', 'соедин connect connection', 'поток stream thread', 'памят memory',
  'кеш cache', 'кэш cache', 'удал remove delete', 'добав add', 'созда create', 'провер check',
  'путь path', 'таблиц table', 'сброс reset', 'таймер timer', 'интервал interval', 'время time',
  'начал start', 'конец end', 'заверш end finish', 'переход transition', 'смен switch change',
  'состоян state', 'режим mode', 'скорост speed', 'положен position', 'движен move motion',
  'камер camera', 'поворот rotation rotate', 'прицел aim scope crosshair', 'масштаб zoom scale',
  'анимац animation', 'сцен scene', 'звук sound audio', 'эффект effect', 'свет light',
  'игрок player', 'персонаж character player', 'враг enemy', 'противник enemy', 'союзник teammate ally',
  'команд team command', 'бот bot', 'наблюд spectate spectator', 'жив alive', 'смерт death died',
  'мертв dead', 'возрож respawn', 'оруж weapon', 'выстрел shot fire', 'стрельб shoot fire',
  'пул bullet', 'патрон ammo', 'магазин magazine shop', 'перезаряд reload', 'урон damage',
  'здоров health', 'взрыв explosion', 'дым smoke', 'облак cloud', 'огонь fire', 'плам flame', 'защит protection',
  'появлен spawn', 'снаряд projectile', 'столкнов collision', 'брон armor', 'оптик scope zoom',
  'препят obstacle', 'прыж jump', 'гравитац gravity', 'физик physics', 'атак attack',
  'испытан challenge', 'задач task', 'уров level', 'гибел death', 'рестарт restart', 'старт start', 'гранат grenade', 'ослеп blind flash', 'вспыш flash',
  'раунд round', 'матч match', 'побед win victory', 'счет score', 'статистик stats statistics',
  'точност accuracy', 'попадан hit', 'цел target', 'трениров practice training', 'карт map',
  'покуп buy purchase', 'инвентар inventory', 'баланс balance', 'денег money', 'наград reward',
  'бомб bomb', 'модел model', 'сетев network', 'сервер server', 'клиент client',
]) {
  const [root,...terms] = row.split(' ');
  glossary.set(root!,terms);
}

export function words(value:string) {
  return value.replace(/([A-Z]+)([A-Z][a-z])/g,'$1 $2').replace(/([a-z0-9])([A-Z])/g,'$1 $2')
    .toLowerCase().replaceAll('ё','е').split(/[^\p{L}\p{N}]+/u)
    .filter(s=>s.length>=2 && s.length<=96 && !/^\d+$/u.test(s));
}

const stop=new Set('to in on for of at by if it is or as and the can not with from do how this that when fix change file code should after before function const return true false new var def js ts gd py rs'.split(' '));
// Instruction boilerplate and function words that should not count as task
// terms in coverage signals. Domain words are never listed here.
export const meta=new Set(`fix fixes fixed fixing change changes changed changing update updates updated updating add adds added adding remove removes removed removing delete deletes deleted deleting make makes made making use uses used using need needs needed should would could must will shall may might please thanks thank file files code codebase project task tasks issue issues bug bugs problem problems function functions method methods class classes module modules implement implements implemented implementation correctly correct ensure ensures also just only both all each any every some same other others another new old current currently existing exist exists here there this that these those they them their its he she we you your our my me us when where why how what which who whose while during before after between through under over against about above below off out up down into onto from per via etc so not no yes if then else than as or and`.split(/\s+/));
export const genericSymbols=new Set(`_ready _process _physics_process _input _unhandled_input _unhandled_key_input _enter_tree _exit_tree _init _notification _draw _to_string _call init initialize setup update refresh tick process reset get set to_string print log debug main run new create destroy free show hide enable disable open close load save emit connect disconnect call on_ready ready start stop pause resume apply handle clear add remove delete push pop find search send receive read write sync check validate equals hash clone copy next prev begin end first last size count empty is_empty len keys values`.split(/\s+/));
const ruMeta='при во на за для из с со по как что это к от о об обо не ни но да нет есть был была было были быть будет будут может могут должна должно должны должен нужен нужна нужно нужны надо можно нельзя чтобы или либо если когда где куда откуда почему зачем пока после перед через между около возле вокруг также тоже только уже ещё еще даже именно просто сейчас теперь затем потом сначала снова опять всегда никогда иногда часто редко все всё весь вся всех всего одна один одно одни два две три несколько много мало больше меньше более менее самый самая самое самые такое такой такая такие этот эта эти тот та те его её ее их свой своя свое свои себя сам сама само сами нам вам вас им ей ней него неё нее них который которая которое которые которого которой которых исправь исправить исправляет исправление измени изменить изменяет изменение изменения добавь добавить добавление добавления убери убрать удали удалить удаление сделай сделать делает делают сохрани сохранить сохраняет сохранение восстанови восстановить восстановление восстановлено проверь проверить проверяет проверка обнови обновить обновление обновляет работает работают работать работу нужный нужная нужное нужные остальное остальные остальных другой другая другое другие других другом новое новая новые новых новом старое старая старые старых старом прежними прежний прежняя прежнее обычно обычное обычный обычная повторный повторное повторная повторном повторно каждый каждая каждое каждые каждую каждых любой любая любые данным данная данное данные данных вместо кроме';
for(const w of ruMeta.split(' '))meta.add(w);

export type TermGroup={source:string;weight:number;keys:string[];exact:boolean};
// Single term construction used by search, the TS hint selector and the
// native vocabulary. Groups remember which index keys each task word can match.
export function queryTermGroups(query:string,translate=true) {
  const terms=new Map<string,number>();
  const groups:TermGroup[]=[];
  const add=(t:string,w:number)=>{
    if(terms.size<96||terms.has(t))terms.set(t,Math.max(terms.get(t)??0,w));
  };
  // Prefer recent, specific instructions if a long prompt contains boilerplate.
  const sections=query.trim().split(/\r?\n\s*\r?\n/u);
  const last=sections.at(-1)!;
  const title=new Set(words(last.split(/[.!?\n]/u,1)[0]!.slice(0,120)));
  const focus=new Set(words(last));
  for(const word of words(query).reverse()){
    if(stop.has(word))continue;
    const weight=query.length<120?1:title.has(word)?2:focus.has(word)?1:0.18;
    add(word,weight);
    const keys=[word];
    if(translate&&/^[а-я]+$/u.test(word)){
      for(let n=Math.min(12,word.length);n>=3;n--){
        const equivalents=glossary.get(word.slice(0,n));
        if(!equivalents)continue;
        for(const term of equivalents){add(term,weight*0.72/Math.sqrt(equivalents.length));keys.push(term);}
        break;
      }
    }
    groups.push({source:word,weight,keys,exact:false});
  }
  for(const id of query.match(/[\p{L}_$][\p{L}\p{N}_$]{1,95}/gu)??[]){
    if(terms.size>=128)break;
    if(words(id).length>1||id.startsWith('_')){
      const key='='+id.toLowerCase();
      if(!terms.has(key)){terms.set(key,3);groups.push({source:key,weight:3,keys:[key],exact:true});}
    }
  }
  return {terms,groups:groups.filter(g=>terms.has(g.source))
    .map(g=>({...g,keys:g.keys.filter(k=>terms.has(k))}))};
}
export function queryTerms(query:string,translate=true) {
  return queryTermGroups(query,translate).terms;
}

// Send the same vocabulary to the offline native worker.
export function searchVocabulary(){
  return {glossary:Object.fromEntries(glossary),stop:[...stop],meta:[...meta],generic:[...genericSymbols]};
}
